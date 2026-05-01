// popup.js — handles UI interaction and communicates with the content script

const scrapeBtn = document.getElementById('scrapeBtn');
const statusEl  = document.getElementById('status');
const countEl   = document.getElementById('recordCount');
const resultsEl = document.getElementById('results');
const exportBtn = document.getElementById('exportBtn');
const deepCrawlToggle = document.getElementById('deepCrawlToggle');
const placesApiToggle = document.getElementById('placesApiToggle');
const apiField = document.getElementById('apiField');
const apiKeyInput = document.getElementById('apiKeyInput');

let scrapedData = [];

placesApiToggle.addEventListener('change', () => {
  apiField.style.display = placesApiToggle.checked ? 'block' : 'none';
});

scrapeBtn.addEventListener('click', async () => {
  scrapeBtn.disabled = true;
  statusEl.textContent = placesApiToggle.checked
    ? 'Fetching phone numbers from official Google Places API...'
    : (deepCrawlToggle.checked
        ? 'Crawling loaded result rows without opening profiles...'
        : 'Extracting currently visible records without moving the page...');
  resultsEl.innerHTML  = '';
  exportBtn.style.display = 'none';
  exportBtn.disabled = true;
  countEl.style.display = 'none';
  countEl.textContent = '0 records ready';
  scrapedData = [];

  try {
    // Get the active tab
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    let data = [];

    if (placesApiToggle.checked) {
      const apiKey = apiKeyInput.value.trim();
      if (!apiKey) throw new Error('Enter a Google Places API key first.');

      const queryResult = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: getCurrentSearchQuery
      });
      const query = queryResult[0]?.result || '';
      if (!query) throw new Error('Could not detect the search query from this tab.');

      data = normalizeRecords(await fetchPlacesApiRecords(query, apiKey));
    } else {
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: runScraper,
        args: [{ deepCrawl: deepCrawlToggle.checked }]
      });

      data = normalizeRecords(results[0]?.result ?? []);
    }

    if (!data || data.length === 0) {
      statusEl.textContent = 'No visible business records found on this page.';
      resultsEl.innerHTML  = '<p class="empty-msg">No visible local business cards were found. Try scrolling the Places results once, then scrape again.</p>';
    } else {
      scrapedData = data;
      statusEl.textContent = `Found ${data.length} result(s).`;
      countEl.textContent = `${data.length} extracted record${data.length === 1 ? '' : 's'} ready to download`;
      countEl.style.display = 'block';
      renderResults(data);
      exportBtn.style.display = 'block';
      exportBtn.disabled = false;
    }
  } catch (err) {
    statusEl.textContent = 'Error: ' + err.message;
    console.error(err);
  } finally {
    scrapeBtn.disabled = false;
  }
});

async function fetchPlacesApiRecords(query, apiKey) {
  const response = await fetch('https://places.googleapis.com/v1/places:searchText', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': apiKey,
      'X-Goog-FieldMask': [
        'places.id',
        'places.displayName',
        'places.formattedAddress',
        'places.nationalPhoneNumber',
        'places.internationalPhoneNumber',
        'places.websiteUri',
        'places.types',
        'places.primaryTypeDisplayName'
      ].join(',')
    },
    body: JSON.stringify({
      textQuery: query,
      maxResultCount: 20
    })
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Places API request failed (${response.status}): ${errorText.slice(0, 160)}`);
  }

  const payload = await response.json();
  return (payload.places || []).map(place => {
    const phones = [place.nationalPhoneNumber, place.internationalPhoneNumber]
      .filter(Boolean)
      .filter((phone, index, list) => list.indexOf(phone) === index);

    return {
      name: place.displayName?.text || '',
      address: place.formattedAddress || '',
      businessType: place.primaryTypeDisplayName?.text || (place.types || []).slice(0, 2).join(', '),
      emails: [],
      phones,
      website: place.websiteUri || ''
    };
  });
}

function normalizeRecords(records) {
  const merged = new Map();

  records
    .map(record => ({
      name: String(record.name || '').trim(),
      address: String(record.address || '').trim(),
      businessType: String(record.businessType || '').trim(),
      emails: Array.isArray(record.emails) ? record.emails.filter(Boolean) : [],
      phones: uniquePhones(Array.isArray(record.phones) ? record.phones.filter(Boolean) : []),
      website: String(record.website || '').trim()
    }))
    .filter(record => !isInvalidRecordName(record.name))
    .filter(record => record.phones.length || record.emails.length || (record.name && (record.address || record.businessType || record.website)))
    .forEach(record => {
      const key = getRecordMergeKey(record);
      const existing = merged.get(key);
      merged.set(key, existing ? mergeNormalizedRecords(existing, record) : record);
    });

  return Array.from(merged.values())
    .map(record => ({ ...record, phones: uniquePhones(record.phones), emails: uniqueValues(record.emails) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function getRecordMergeKey(record) {
  const phoneKeys = record.phones.map(normalizePhoneKey).filter(Boolean).sort().join('|');
  const address = record.address.toLowerCase().replace(/\s+/g, ' ').trim();
  if (phoneKeys) return `phone:${phoneKeys}|addr:${address}`;
  return `name:${record.name.toLowerCase()}|addr:${address}|type:${record.businessType.toLowerCase()}`;
}

function mergeNormalizedRecords(existing, incoming) {
  return {
    name: pickBetterBusinessName(existing.name, incoming.name),
    address: pickLonger(existing.address, incoming.address),
    businessType: pickLonger(existing.businessType, incoming.businessType),
    emails: uniqueValues(existing.emails.concat(incoming.emails)),
    phones: uniquePhones(existing.phones.concat(incoming.phones)),
    website: existing.website || incoming.website || ''
  };
}

function pickBetterBusinessName(first, second) {
  if (isInvalidRecordName(first)) return second || '';
  if (isInvalidRecordName(second)) return first || '';
  if (!first) return second || '';
  if (!second) return first || '';
  const firstScore = getBusinessNameScore(first);
  const secondScore = getBusinessNameScore(second);
  return secondScore > firstScore ? second : first;
}

function getBusinessNameScore(name) {
  let score = String(name || '').length;
  if (/\b(market|vendor|cafe|coffee|restaurant|shop|store|planet|salon|hair|food|bistro|station)\b/i.test(name)) score += 40;
  if (/\d/.test(name)) score -= 15;
  if (/\b(open|closed|dine-in|delivery|guzape|address|phone)\b/i.test(name)) score -= 80;
  return score;
}

function pickLonger(first, second) {
  return String(second || '').length > String(first || '').length ? second : first;
}

function uniqueValues(values) {
  return Array.from(new Set(values.map(value => String(value || '').trim()).filter(Boolean)));
}

function uniquePhones(phones) {
  const seen = new Set();
  const result = [];
  phones.forEach(phone => {
    const clean = String(phone || '').replace(/\s+/g, ' ').trim().replace(/[.,;:]$/, '');
    const key = normalizePhoneKey(clean);
    if (!key || seen.has(key)) return;
    seen.add(key);
    result.push(clean);
  });
  return result;
}

function normalizePhoneKey(phone) {
  let digits = String(phone || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('234') && digits.length >= 13) digits = `0${digits.slice(3)}`;
  if (digits.length > 11) digits = digits.slice(-11);
  return digits;
}

function isInvalidRecordName(name) {
  const value = String(name || '').trim();
  if (!value) return true;
  if (extractPhonesFromPlainText(value).length > 0) return true;
  if (/^(open|closed|closes|opens|opening|hours|dine-in|takeaway|delivery|no-contact delivery|in-store pick-up|in-store shopping|view menu|directions|call|website|save|share|reviews?|photos)$/i.test(value)) return true;
  if (/\b(open|closed|closes|opens)\b\s*[·•-]/i.test(value)) return true;
  if (/\b(dine-in|takeaway|delivery|no-contact delivery|in-store pick-up|in-store shopping)\b/i.test(value)) return true;
  if (/^[A-Z][a-z]+\s*[·•-]\s*\+?\d/i.test(value)) return true;
  if (/^[A-Z][a-z]+\s*[·•-]\s*\d/i.test(value)) return true;
  if (/^(guzape|wuse|garki|maitama|asokoro|kubwa|jabi|utako|gwarinpa|abuja)$/i.test(value)) return true;
  return false;
}

function extractPhonesFromPlainText(text) {
  const normalizedText = String(text || '')
    .replace(/\u00a0/g, ' ')
    .replace(/[‐‑‒–—]/g, '-')
    .replace(/\s+/g, ' ');
  const patterns = [
    /(?:\+?234[\s\-.]?|0)\d{3}[\s\-.]?\d{3}[\s\-.]?\d{3,4}/g,
    /(?:\+?\d{1,3}[\s\-.]?)?\(?\d{3}\)?[\s\-.]?\d{3}[\s\-.]?\d{4}/g,
    /(?:\+?\d[\d\s().-]{6,}\d)/g
  ];
  return patterns.flatMap(pattern => normalizedText.match(pattern) || []);
}

// ── Render result cards ───────────────────────────────────────────────────────
function renderResults(data) {
  data.forEach((biz, idx) => {
    const card = document.createElement('div');
    card.className = 'result-card';

    const nameHTML = biz.name
      ? `<h3>${escHtml(biz.name)}</h3>`
      : `<h3 class="unnamed">Business #${idx + 1}</h3>`;

    function fieldRow(label, value, href) {
      const content = href && value
        ? `<a href="${escHtml(href)}" target="_blank" rel="noopener">${escHtml(value)}</a>`
        : escHtml(value || '');
      const copyBtn = value
        ? `<button class="copy-btn" data-copy="${escHtml(value)}">Copy</button>`
        : '';
      return `
        <div class="field">
          <span class="label">${label}</span>
          <span class="value">${content || '<span class="na">&mdash;</span>'}${copyBtn}</span>
        </div>`;
    }

    const phonePrimary    = biz.phones[0] || '';
    const phoneAdditional = biz.phones.slice(1).join('  ·  ') || '';

    card.innerHTML = nameHTML
      + fieldRow('Type',      biz.businessType)
      + fieldRow('Address',   biz.address)
      + fieldRow('Phone',     phonePrimary,    phonePrimary ? `tel:${phonePrimary}` : '')
      + (phoneAdditional ? fieldRow('Alt Phone', phoneAdditional) : '')
      + (biz.emails.length
          ? biz.emails.map(e => fieldRow('Email', e, `mailto:${e}`)).join('')
          : fieldRow('Email', ''))
      + fieldRow('Website',   biz.website, biz.website);

    resultsEl.appendChild(card);
  });

  // Copy-to-clipboard
  resultsEl.querySelectorAll('.copy-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      navigator.clipboard.writeText(btn.dataset.copy).then(() => {
        const orig = btn.textContent;
        btn.textContent = 'Copied!';
        setTimeout(() => { btn.textContent = orig; }, 1500);
      });
    });
  });
}

// ── Excel export (SpreadsheetML / .xls) ──────────────────────────────────────
exportBtn.addEventListener('click', () => {
  const xml  = buildExcelXML(scrapedData);
  const blob = new Blob([xml], { type: 'application/vnd.ms-excel;charset=utf-8' });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement('a');
  a.href     = url;
  a.download = 'business_data.xls';
  a.click();
  URL.revokeObjectURL(url);
});

/**
 * Builds an Excel-compatible SpreadsheetML XML string.
 * Excel opens .xls SpreadsheetML files natively with full column/style support.
 * Columns: Business Name | Address | Business Type | Email | Phone | Additional Phone | Website
 */
function buildExcelXML(data) {
  // XML-safe escape
  function cx(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  function cell(value, styleId) {
    const style = styleId ? ` ss:StyleID="${styleId}"` : '';
    return `<Cell${style}><Data ss:Type="String">${cx(value)}</Data></Cell>`;
  }

  const COLUMNS = [
    { header: 'Business Name',    width: 180 },
    { header: 'Address',          width: 220 },
    { header: 'Business Type',    width: 130 },
    { header: 'Email',            width: 180 },
    { header: 'Phone',            width: 130 },
    { header: 'Additional Phone', width: 130 },
    { header: 'Website',          width: 200 },
  ];

  const colDefs = COLUMNS
    .map(c => `<Column ss:Width="${c.width}"/>`)
    .join('\n      ');

  const headerRow = '<Row ss:Height="20">'
    + COLUMNS.map(c => cell(c.header, 'header')).join('')
    + '</Row>';

  const dataRows = data.map(biz => {
    return '<Row>'
      + cell(biz.name         || '')
      + cell(biz.address      || '')
      + cell(biz.businessType || '')
      + cell(biz.emails.join('; '))
      + cell(biz.phones[0]                   || '')
      + cell(biz.phones.slice(1).join('; ')  || '')
      + cell(biz.website      || '')
      + '</Row>';
  }).join('\n      ');

  return `<?xml version="1.0" encoding="UTF-8"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook
  xmlns="urn:schemas-microsoft-com:office:spreadsheet"
  xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"
  xmlns:x="urn:schemas-microsoft-com:office:excel"
  xmlns:html="http://www.w3.org/TR/REC-html40">
  <Styles>
    <Style ss:ID="header">
      <Alignment ss:Horizontal="Center" ss:Vertical="Center" ss:WrapText="0"/>
      <Font ss:Bold="1" ss:Color="#FFFFFF" ss:Size="11" ss:FontName="Segoe UI"/>
      <Interior ss:Color="#1A73E8" ss:Pattern="Solid"/>
      <Borders>
        <Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#FFFFFF"/>
      </Borders>
    </Style>
  </Styles>
  <Worksheet ss:Name="Business Data">
    <Table ss:DefaultRowHeight="16">
      ${colDefs}
      ${headerRow}
      ${dataRows}
    </Table>
    <WorksheetOptions xmlns="urn:schemas-microsoft-com:office:excel">
      <Selected/>
      <FreezePanes/>
      <FrozenNoSplit/>
      <SplitHorizontal>1</SplitHorizontal>
      <TopRowBottomPane>1</TopRowBottomPane>
      <ActivePane>2</ActivePane>
    </WorksheetOptions>
  </Worksheet>
</Workbook>`;
}

// ── HTML-escape utility ───────────────────────────────────────────────────────
function escHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getCurrentSearchQuery() {
  const searchInput = document.querySelector('textarea[name="q"], input[name="q"], [aria-label="Search"]');
  const fromInput = searchInput?.value?.trim();
  if (fromInput) return fromInput;

  try {
    const url = new URL(location.href);
    const query = url.searchParams.get('q') || url.searchParams.get('query');
    if (query) return query.trim();
  } catch (_) {}

  return document.title
    .replace(/- Google Search$/i, '')
    .replace(/Google Maps$/i, '')
    .trim();
}

// =============================================================================
// PAGE-INJECTED SCRAPER
// Serialised with .toString() and executed inside the active tab by
// chrome.scripting.executeScript. Must be 100% self-contained.
// =============================================================================
async function runScraper(options = {}) {

  // ── 1. JSON-LD structured data (most reliable) ──────────────────────────
  function extractFromJsonLD() {
    const found = [];
    document.querySelectorAll('script[type="application/ld+json"]').forEach(script => {
      try {
        const raw   = JSON.parse(script.textContent);
        const items = Array.isArray(raw) ? raw : [raw];
        items.forEach(item => {
          const entries = item['@graph'] ? item['@graph'] : [item];
          entries.forEach(entry => {
            const typeRaw = entry['@type'] || '';
            const types   = Array.isArray(typeRaw) ? typeRaw : [typeRaw];
            const isBiz = types.some(t =>
              /LocalBusiness|Organization|Restaurant|Store|Hotel|Cafe|Bar|MedicalBusiness|HealthAndBeautyBusiness|FoodEstablishment|AutoDealer|LegalService|FinancialService/i.test(t)
            );
            if (!isBiz && !entry.telephone && !entry.email) return;

            const addr = entry.address || {};
            const addressStr = [
              addr.streetAddress,
              addr.addressLocality,
              addr.addressRegion,
              addr.postalCode,
              addr.addressCountry
            ].filter(Boolean).join(', ');

            const phones = [];
            if (entry.telephone) {
              (Array.isArray(entry.telephone) ? entry.telephone : [entry.telephone])
                .forEach(p => phones.push(p));
            }
            const emails = [];
            if (entry.email) {
              (Array.isArray(entry.email) ? entry.email : [entry.email])
                .forEach(e => emails.push(e.toLowerCase()));
            }

            found.push({
              name:         entry.name || '',
              address:      addressStr,
              businessType: types.filter(t => t !== 'Thing').join(', '),
              phones,
              emails,
              website: entry.url
                || (Array.isArray(entry.sameAs) ? entry.sameAs[0] : entry.sameAs)
                || ''
            });
          });
        });
      } catch (e) { /* malformed JSON-LD */ }
    });
    return found;
  }

  // ── 2. Google Maps — single business panel ──────────────────────────────
  function extractGoogleMapsListing() {
    const nameEl = document.querySelector(
      'h1.DUwDvf, h1[class*="fontHeadlineLarge"], h1[class*="fontHeadLineLarge"]'
    );
    if (!nameEl) return null;
    const name = nameEl.innerText.trim();

    // Business type / category
    let businessType = '';
    for (const sel of [
      'button[jsaction*="category"]',
      '.DkEaL',
      '[class*="LBgpqf"] .fontBodyMedium',
      '[jsaction*="pane.rating.category"]'
    ]) {
      const el = document.querySelector(sel);
      if (el && el.innerText.trim()) { businessType = el.innerText.trim(); break; }
    }

    // Address
    let address = '';
    const addrEl = document.querySelector(
      '[data-item-id="address"], button[aria-label*="ddress" i]'
    );
    if (addrEl) {
      const lbl = addrEl.getAttribute('aria-label') || '';
      address = lbl.replace(/^Address:\s*/i, '').trim()
              || addrEl.querySelector('[class*="Io6YTe"], .rogA2c')?.innerText?.trim()
              || addrEl.innerText.trim();
    }

    // Website — strip Google redirect wrappers
    let website = '';
    const siteEl = document.querySelector(
      'a[data-item-id="authority"], a[aria-label*="ebsite" i]'
    );
    if (siteEl) {
      website = siteEl.getAttribute('href') || '';
      try {
        const u = new URL(website);
        if (u.hostname.includes('google.com') && u.searchParams.get('q')) {
          website = u.searchParams.get('q');
        }
      } catch (_) {}
    }

    return {
      name, address, businessType,
      phones: extractPhones(document),
      emails: extractEmails(document),
      website
    };
  }

  // ── 3. Google Maps — search result feed ─────────────────────────────────
  function extractGoogleMapsList() {
    const results = [];
    document.querySelectorAll('[role="feed"] > div[jsaction]').forEach(item => {
      const heading = item.querySelector('[role="heading"]');
      if (!heading) return;
      const name = heading.innerText.trim();
      if (!name) return;

      let address = '';
      const addrEl = item.querySelector('[aria-label*="ddress" i]');
      if (addrEl) address = (addrEl.getAttribute('aria-label') || '')
        .replace(/^Address:\s*/i, '').trim();

      let businessType = '';
      const typeEl = item.querySelector('.DkEaL, [class*="category"]');
      if (typeEl) businessType = typeEl.innerText.trim();

      let website = '';
      const siteEl = item.querySelector('a[data-item-id="authority"]');
      if (siteEl) website = siteEl.getAttribute('href') || '';

      results.push({
        name, address, businessType,
        phones: extractPhones(item),
        emails: extractEmails(item),
        website
      });
    });
    return results;
  }

  // ── 4. Google Search Places/local pack cards ───────────────────────────
  function extractGoogleSearchPlaces() {
    if (!/google\./i.test(location.hostname)) return [];

    const cards = getGoogleSearchPlaceCards();
    const cardRecords = cards
      .map(parseGoogleSearchPlaceCard)
      .filter(hasUsefulBusinessDetails);

    return dedupeRecords(
      attachLooseVisiblePhones(
        cardRecords.concat(parseGoogleSearchPlacesFromVisibleLines())
      )
    );
  }

  async function extractGoogleSearchPlacesSafely(deepCrawl) {
    const originalWindowX = window.scrollX;
    const originalWindowY = window.scrollY;
    const scrollTarget = findGooglePlacesScrollContainer();
    const originalScrollTop = scrollTarget ? scrollTarget.scrollTop : 0;
    const records = [];

    try {
      records.push(...extractGoogleSearchPlaces());
      const openPanelRecord = extractOpenGoogleSearchProfilePanel();
      if (openPanelRecord) records.push(openPanelRecord);

      if (deepCrawl && scrollTarget) {
        let idleRounds = 0;
        for (let round = 0; round < 12; round += 1) {
          const beforeCount = mergeRecordSets(records, []).length;
          if (!scrollGooglePlacesResults(scrollTarget)) break;
          await sleep(650);
          records.push(...extractGoogleSearchPlaces());

          const afterCount = mergeRecordSets(records, []).length;
          idleRounds = afterCount === beforeCount ? idleRounds + 1 : 0;
          if (idleRounds >= 2) break;
        }
      }
    } finally {
      if (scrollTarget) scrollTarget.scrollTop = originalScrollTop;
      window.scrollTo(originalWindowX, originalWindowY);
    }

    return mergeRecordSets(records, []).filter(hasUsefulBusinessDetails);
  }

  function extractOpenGoogleSearchProfilePanel() {
    const panel = findBestCurrentGooglePanel();
    if (!panel) return null;
    const lines = getLines(panel);
    const phones = extractPhones(panel);
    const name = getBusinessName(panel, lines);
    if (!name) return null;
    return {
      name,
      address: getAddressFromLines(lines, phones),
      businessType: getBusinessTypeFromLines(lines),
      phones,
      emails: extractEmails(panel),
      website: getWebsite(panel)
    };
  }

  function mergeRecordSets(baseRecords, enrichedRecords) {
    const byName = new Map();
    baseRecords.concat(enrichedRecords).forEach(record => {
      if (!record || !record.name) return;
      const key = normalizeText(record.name).toLowerCase();
      const existing = byName.get(key);
      byName.set(key, existing ? mergeRecords(existing, record) : record);
    });
    return Array.from(byName.values());
  }

  function findGooglePlacesScrollContainer() {
    const cards = getGoogleSearchPlaceCards();
    const firstCard = cards[0];
    if (!firstCard) return document.scrollingElement;

    let current = firstCard.parentElement;
    while (current && current !== document.body) {
      if (current.scrollHeight > current.clientHeight + 120) return current;
      current = current.parentElement;
    }

    return document.scrollingElement;
  }

  function scrollGooglePlacesResults(scrollTarget) {
    const before = scrollTarget.scrollTop;
    const distance = Math.max(420, Math.floor((scrollTarget.clientHeight || window.innerHeight) * 0.85));
    scrollTarget.scrollTop = before + distance;
    return scrollTarget.scrollTop > before;
  }

  function recordKey(record) {
    return [
      normalizeText(record.name).toLowerCase(),
      normalizeText(record.address).toLowerCase(),
      (record.phones || [])[0] || ''
    ].join('|');
  }

  function getCurrentPanelText() {
    const panel = findBestCurrentGooglePanel();
    return panel ? normalizeText(panel.innerText || '') : '';
  }

  function getGoogleSearchPlaceCards() {
    const candidates = Array.from(document.querySelectorAll('div, li'))
      .filter(isLikelyLocalResultCard)
      .sort((a, b) => getLines(a).join('\n').length - getLines(b).join('\n').length);

    const cards = [];
    candidates.forEach(candidate => {
      if (!cards.some(card => candidate.contains(card) || card.contains(candidate))) {
        cards.push(candidate);
      }
    });

    return cards;
  }

  async function waitForPanelUpdate(name, previousPanelText) {
    const started = Date.now();
    while (Date.now() - started < 2600) {
      await sleep(250);
      const panel = findGoogleSearchDetailPanel(name);
      if (panel && extractPhones(panel).length > 0) return;
      if (panel && /Website|View Menu|Call|Directions|Address|Open|Closed|Closes|Opens/i.test(panel.innerText || '')) return;
      const currentPanelText = getCurrentPanelText();
      if (currentPanelText && currentPanelText !== previousPanelText && /Call|Website|View Menu|Directions|Open|Closed/i.test(currentPanelText)) return;
    }
  }

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function findGoogleSearchDetailPanel(name) {
    const normalizedName = normalizeText(name).toLowerCase();
    const namedPanel = Array.from(document.querySelectorAll('div, section, article'))
      .filter(node => {
        const text = node.innerText || '';
        if (text.length < 40 || text.length > 3500) return false;
        if (!normalizeText(text).toLowerCase().includes(normalizedName)) return false;
        return /Call|Website|View Menu|Directions|Address|Open|Closed|Closes|Opens|Phone/i.test(text)
          || extractPhones(node).length > 0;
      })
      .sort((a, b) => getPanelScore(b) - getPanelScore(a) || (a.innerText || '').length - (b.innerText || '').length)[0] || null;

    return namedPanel || findBestCurrentGooglePanel();
  }

  function findBestCurrentGooglePanel() {
    return Array.from(document.querySelectorAll('div, section, article'))
      .filter(node => {
        const text = node.innerText || '';
        if (text.length < 40 || text.length > 3500) return false;
        return /Call|Website|View Menu|Directions|Address|Open|Closed|Closes|Opens|Phone/i.test(text)
          || extractPhones(node).length > 0;
      })
      .sort((a, b) => getPanelScore(b) - getPanelScore(a) || (a.innerText || '').length - (b.innerText || '').length)[0] || null;
  }

  function getPanelScore(node) {
    const text = node.innerText || '';
    let score = 0;
    score += extractPhones(node).length * 10;
    if (/Call|Phone/i.test(text)) score += 5;
    if (/Website|View Menu/i.test(text)) score += 4;
    if (/Directions|Address/i.test(text)) score += 3;
    if (/Open|Closed|Closes|Opens/i.test(text)) score += 2;
    return score;
  }

  function extractGoogleSearchDetailPanel(name) {
    const panel = findGoogleSearchDetailPanel(name);
    if (!panel) return null;

    const lines = getLines(panel);
    const phones = extractPhones(panel);
    return {
      name,
      address: getAddressFromLines(lines, phones),
      businessType: getBusinessTypeFromLines(lines),
      phones,
      emails: extractEmails(panel),
      website: getWebsite(panel)
    };
  }

  function mergeRecords(baseRecord, panelRecord) {
    if (!panelRecord) return baseRecord;
    return {
      name: panelRecord.name || baseRecord.name,
      address: panelRecord.address || baseRecord.address || '',
      businessType: panelRecord.businessType || baseRecord.businessType || '',
      phones: mergeUnique(baseRecord.phones, panelRecord.phones),
      emails: mergeUnique(baseRecord.emails, panelRecord.emails),
      website: panelRecord.website || baseRecord.website || ''
    };
  }

  function mergeUnique(first, second) {
    return Array.from(new Set([].concat(first || [], second || []).filter(Boolean)));
  }

  function normalizeText(text) {
    return String(text || '').replace(/\s+/g, ' ').trim();
  }

  function isGoogleLocalSearchPage() {
    if (!/google\./i.test(location.hostname)) return false;
    const url = location.href;
    const pageText = document.body?.innerText || '';
    return /tbm=lcl|udm=1|[?&]q=/i.test(url) && /Places|Directions|Open now|Top rated|Sponsored/i.test(pageText);
  }

  function hasUsefulBusinessDetails(record) {
    if (!record || !record.name) return false;
    return Boolean(record.address || record.website || record.phones.length || record.emails.length);
  }

  function parseGoogleSearchPlacesFromVisibleLines() {
    const lines = getLines(document.body);
    const records = [];

    for (let index = 0; index < lines.length; index += 1) {
      const name = lines[index];
      if (!isBusinessNameCandidate(name)) continue;

      const lookAhead = lines.slice(index + 1, index + 14);
      const ratingLine = lookAhead.find(isRatingOrCategoryLine);
      const nearbyText = lookAhead.join(' ');
      const nearbyPhones = extractPhonesFromText(nearbyText);
      if (!ratingLine) continue;

      const detailLines = [ratingLine].concat(lookAhead).filter(Boolean);
      const phones = extractPhonesFromText(detailLines.join(' '));
      const hasBusinessSignal = phones.length > 0 || /\b(Open|Closed|Closes|Opens|Directions|Dine-in|Takeaway|Delivery|Store|Restaurant|Cafe|Market|Vendor)\b/i.test(lookAhead.join(' '));
      if (!hasBusinessSignal) continue;

      records.push({
        name,
        address: getAddressFromLines(detailLines, phones),
        businessType: getBusinessTypeFromLines(ratingLine ? [ratingLine] : lookAhead),
        phones,
        emails: extractEmailsFromText(detailLines.join(' ')),
        website: ''
      });
    }

    return records.filter(hasUsefulBusinessDetails);
  }

  function isLikelyLocalResultCard(el) {
    const lines = getLines(el);
    const text = lines.join(' ');
    if (lines.length < 3 || text.length < 35 || text.length > 1400) return false;
    const hasRating = /(\d\.\d|★|\([\d.,Kk]+\))/.test(text);
    const hasLocalSignal = /Directions|Website|Call|Open|Closed|Closes|Opens|Dine-in|Takeaway|Delivery|Sponsored|Restaurant|Cafe|Coffee|Shop|Store|Market/i.test(text);
    const hasAddressSignal = /\b(road|rd|street|st|avenue|ave|crescent|close|drive|dr|area|district|market|plaza|suite|block|zone)\b/i.test(text);
    const hasPhone = /(?:\+?234[\s\-.]?|0)\d{3}[\s\-.]?\d{3}[\s\-.]?\d{4}|\d{3}[\s\-.]?\d{3}[\s\-.]?\d{4}/.test(text);
    if (!hasRating && !hasPhone) return false;
    if (!hasLocalSignal && !hasAddressSignal) return false;
    if (/Scrape This Page|Download Excel|Educational use only/i.test(text)) return false;
    return true;
  }

  function parseGoogleSearchPlaceCard(card) {
    const lines = getLines(card);
    const phones = mergeUnique(extractPhones(card), extractPhonesFromText(lines.join(' ')));
    const emails = extractEmails(card);
    const name = getBusinessName(card, lines);
    if (!name) return null;

    return {
      name,
      address: getAddressFromLines(lines, phones),
      businessType: getBusinessTypeFromLines(lines),
      phones,
      emails,
      website: getWebsite(card)
    };
  }

  function getLines(root) {
    return (root.innerText || root.textContent || '')
      .split('\n')
      .map(line => line.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .filter((line, index, arr) => arr.indexOf(line) === index);
  }

  function getBusinessName(card, lines) {
    const heading = card.querySelector('[role="heading"], h1, h2, h3');
    const headingText = heading?.innerText?.trim();
    if (headingText && isBusinessNameCandidate(headingText)) return headingText;

    const nameIndex = lines.findIndex((line, index) => {
      if (!isBusinessNameCandidate(line)) return false;
      return lines.slice(index + 1, index + 6).some(isRatingOrCategoryLine);
    });
    return nameIndex >= 0 ? lines[nameIndex] : '';
  }

  function isBusinessNameCandidate(line) {
    const value = normalizeText(line);
    if (!value || value.length < 2 || value.length > 90) return false;
    if (extractPhonesFromText(value).length > 0) return false;
    if (/^\+?\d|@|\.com\b|\.net\b|\.org\b/i.test(value)) return false;
    if (/★|\d\.\d|\([\d.,Kk]+\)|No reviews|reviews?/i.test(value)) return false;
    if (/\b(Open|Closed|Closes|Opens|Opening|Hours|Labor Day|Top rated|Open now|AI Mode|Images|News|Maps|Places|More)\b/i.test(value)) return false;
    if (/\b(Directions|Website|Call|Save|Share|Overview|Reviews|Photos|Menu|View Menu)\b/i.test(value)) return false;
    if (/\b(Dine-in|Takeaway|Delivery|No-contact delivery|In-store pick-up|In-store shopping|Drive-through)\b/i.test(value)) return false;
    if (/\b(Road|Rd|Street|St|Avenue|Ave|Crescent|Close|Drive|Dr|Area|District|Guzape|Wuse|Garki|Maitama|Asokoro|Kubwa|Jabi|Utako|Gwarinpa)\b\s*(·|-|,)?\s*$/i.test(value)) return false;
    if (/\s[·•]\s/.test(value) && /\b(Restaurant|Cafe|Market|Store|Supplier|Vendor|Delivery|Open|Closed)\b/i.test(value)) return false;
    if (/^[A-Z][a-z]+\s*[·•-]/.test(value)) return false;
    return true;
  }

  function isRatingOrCategoryLine(line) {
    const value = normalizeText(line);
    if (!value) return false;
    return /(\d\.\d|★|\([\d.,Kk]+\)|No reviews)\s*[·•-]\s*[^·•-]+/i.test(value)
      || /^(Restaurant|Cafe|Coffee shop|Market|Store|Vendor|Supplier|Hair extensions supplier|Restaurant supply store)$/i.test(value);
  }

  function getBusinessTypeFromLines(lines) {
    const ratingLine = lines.find(line => /\d\.\d|★|\([\d.,Kk]+\)/.test(line) && line.includes('·'));
    if (!ratingLine) return '';
    const parts = ratingLine.split('·').map(part => part.trim()).filter(Boolean);
    return parts[parts.length - 1] || '';
  }

  function getAddressFromLines(lines, phones) {
    const phoneSet = phones.map(phone => phone.replace(/\D/g, '')).filter(Boolean);
    const addressLine = lines.find(line => {
      const digits = line.replace(/\D/g, '');
      const hasPhone = phoneSet.some(phone => phone && digits.includes(phone.slice(-7)));
      return hasPhone && line.includes('·');
    }) || lines.find(line => {
      if (/Directions|Website|Call|Open|Closed|Closes|Opens|Delivery|★|review/i.test(line)) return false;
      return /\b(road|rd|street|st|avenue|ave|express|way|lane|ln|drive|dr|area|council|market|plaza|suite|block|zone)\b/i.test(line);
    });

    if (!addressLine) return '';
    let address = addressLine;
    phones.forEach(phone => {
      address = address.replace(phone, '');
    });
    return address
      .split('·')[0]
      .replace(/\s+/g, ' ')
      .replace(/[·,-]\s*$/, '')
      .trim();
  }

  function extractPhonesFromText(text) {
    const normalizedText = String(text || '')
      .replace(/\u00a0/g, ' ')
      .replace(/[‐‑‒–—]/g, '-')
      .replace(/\s+/g, ' ');
    const matches = [];
    const patterns = [
      /(?:\+?234[\s\-.]?|0)\d{3}[\s\-.]?\d{3}[\s\-.]?\d{3,4}/g,
      /(?:\+?\d{1,3}[\s\-.]?)?\(?\d{3}\)?[\s\-.]?\d{3}[\s\-.]?\d{4}/g,
      /(?:\+?\d[\d\s().-]{6,}\d)/g
    ];
    patterns.forEach(pattern => {
      (normalizedText.match(pattern) || []).forEach(match => {
        const clean = match.trim().replace(/\s+/g, ' ').replace(/[.,;:]$/, '');
        const digitCount = clean.replace(/\D/g, '').length;
        const looksLikeRating = /^\d\.\d$/.test(clean) || /^\d{1,3}$/.test(clean);
        if (!looksLikeRating && digitCount >= 7 && digitCount <= 15) matches.push(clean);
      });
    });
    return Array.from(new Set(matches)).slice(0, 5);
  }

  function attachLooseVisiblePhones(records) {
    const mergedRecords = mergeRecordSets(records, []);
    const lines = getLines(document.body);

    lines.forEach((line, index) => {
      const phones = extractPhonesFromText(line);
      if (phones.length === 0) return;

      const nearbyLines = lines.slice(Math.max(0, index - 8), Math.min(lines.length, index + 8));
      const nearbyText = nearbyLines.join(' ').toLowerCase();
      const matchingRecord = mergedRecords.find(record => {
        const name = normalizeText(record.name).toLowerCase();
        return name && nearbyText.includes(name);
      });

      if (matchingRecord) {
        matchingRecord.phones = mergeUnique(matchingRecord.phones, phones);
      }
    });

    return mergedRecords;
  }

  function extractEmailsFromText(text) {
    const emailRx = /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g;
    return Array.from(new Set((text.match(emailRx) || []).map(email => email.toLowerCase()))).slice(0, 5);
  }

  function dedupeRecords(records) {
    const seen = new Set();
    return records.filter(record => {
      const key = [
        (record.name || '').toLowerCase(),
        (record.address || '').toLowerCase(),
        (record.phones || [])[0] || ''
      ].join('|');
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  function getWebsite(root) {
    const links = Array.from(root.querySelectorAll('a[href^="http"]'));
    const link = links.find(a => {
      const text = (a.innerText || a.getAttribute('aria-label') || '').trim();
      const href = a.href || '';
      if (/Directions|Maps|Search|Reviews|Photos|Share|Call/i.test(text)) return false;
      if (/google\.[^/]+\/(maps|search|url)/i.test(href) && !/[?&]q=https?:/i.test(href)) return false;
      return true;
    });
    if (!link) return '';

    try {
      const url = new URL(link.href);
      return url.searchParams.get('q') || link.href;
    } catch (_) {
      return link.href || '';
    }
  }

  // ── 5. Generic page fallback ─────────────────────────────────────────────
  function extractGenericPage() {
    const phones = extractPhones(document);
    const emails = extractEmails(document);
    if (!phones.length && !emails.length) return null;

    const name = document.querySelector('h1')?.innerText?.trim()
               || document.title.trim()
               || 'Unknown Business';

    let address = '';
    const addrEl = document.querySelector(
      '[itemtype*="PostalAddress"], [itemprop="address"], address, .address, #address'
    );
    if (addrEl) address = addrEl.innerText.trim().replace(/\s+/g, ' ');

    let businessType = '';
    const typeEl = document.querySelector('meta[property="og:type"]');
    if (typeEl) businessType = typeEl.getAttribute('content') || '';

    return { name, address, businessType, phones, emails, website: window.location.origin };
  }

  // ── Phone extractor ──────────────────────────────────────────────────────
  function extractPhones(root) {
    const found = new Set();
    root.querySelectorAll('a[href^="tel:"]').forEach(a => {
      const num = decodeURIComponent(a.href.replace('tel:', '')).trim();
      if (num) found.add(num);
    });
    root.querySelectorAll('[data-item-id*="phone"], [aria-label*="hone" i]').forEach(el => {
      const lbl   = (el.getAttribute('aria-label') || '').replace(/^Phone:\s*/i, '').trim();
      extractPhonesFromText(lbl).forEach(phone => found.add(phone));
      const txt = el.innerText?.trim();
      extractPhonesFromText(txt || '').forEach(phone => found.add(phone));
    });
    const bodyText = root.innerText || root.textContent || '';
    extractPhonesFromText(bodyText).forEach(phone => found.add(phone));
    return [...found].slice(0, 5);
  }

  // ── Email extractor ──────────────────────────────────────────────────────
  function extractEmails(root) {
    const found = new Set();
    root.querySelectorAll('a[href^="mailto:"]').forEach(a => {
      const email = decodeURIComponent(a.href.replace('mailto:', ''))
        .split('?')[0].trim().toLowerCase();
      if (email && email.includes('@')) found.add(email);
    });
    const bodyText = root.innerText || root.textContent || '';
    const emailRx  = /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g;
    (bodyText.match(emailRx) || []).forEach(m => {
      const em = m.toLowerCase();
      if (!em.match(/\.(png|jpg|jpeg|gif|svg|webp|css|js)$/)) found.add(em);
    });
    return [...found].slice(0, 5);
  }

  // ── Main flow ────────────────────────────────────────────────────────────
  if (isGoogleLocalSearchPage()) {
    const googlePlaces = await extractGoogleSearchPlacesSafely(Boolean(options.deepCrawl));
    if (googlePlaces.length > 0) return googlePlaces;
  }

  const jsonLd = extractFromJsonLD();
  if (jsonLd.length > 0) return jsonLd;

  const mapsSingle = extractGoogleMapsListing();
  if (mapsSingle) return [mapsSingle];

  const mapsList = extractGoogleMapsList();
  if (mapsList.length > 0) return mapsList;

  const googlePlaces = extractGoogleSearchPlaces();
  if (googlePlaces.length > 0) return googlePlaces;

  const generic = extractGenericPage();
  if (generic) return [generic];

  return [];
}
