console.log(`%cgallery-card\n%cVersion: ${'1.4.0'}`, 'color: rebeccapurple; font-weight: bold;', '');

/*
 * Signed media URLs
 * -----------------
 * media_source/resolve_media returns URLs like /media/local/x.jpg?authSig=<JWT>.
 * The signature expires (24h on current Home Assistant). Requesting one after
 * it expires returns 401, and Home Assistant counts every 401 as a failed login:
 * with ip_ban_enabled, a strip of thumbnails using stale URLs bans the viewer's
 * IP within a second. So this card:
 *   - never reuses a URL for more than part of its lifetime,
 *   - rebuilds the gallery before the URLs already in the DOM can expire,
 *   - never re-requests a URL that failed, and stops loading entirely once
 *     Home Assistant has rejected one.
 */
const GC_URL_MAX_REUSE_MS = 6 * 60 * 60 * 1000;      // reuse a cached URL for at most this long
const GC_URL_UNKNOWN_REUSE_MS = 10 * 60 * 1000;      // ...or this long when its expiry can't be read
const GC_MIN_REFRESH_LIFETIME_MS = 10 * 60 * 1000;   // don't auto-rebuild for very short-lived URLs
const GC_STALE_CHECK_MS = 5 * 60 * 1000;             // wall-clock re-check interval (timers pause in sleep)
const GC_LOAD_TIMEOUT_MS = 15000;
const GC_PARALLEL_LOADS = 6;
const GC_DEFAULT_TIME_REGEX = '(\\d{2}[:_\\-]\\d{2}[:_\\-]\\d{2})';
// Config keys that change which media is listed (everything else is visual only)
const GC_DATA_KEYS = ['media_dir', 'folder_pattern', 'file_pattern', 'file_time_regex',
  'show_images', 'show_videos', 'max_items', 'page_size'];

// Lifetime (exp - iat) of a signed URL in ms, or null if it isn't a readable signed URL.
// Uses the token's own span rather than its absolute expiry, so client clock skew doesn't matter.
function gcSignedLifetimeMs(url) {
  try {
    const sig = new URL(url, location.href).searchParams.get('authSig');
    if (!sig) return null;
    const payload = sig.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const { iat, exp } = JSON.parse(atob(payload));
    const ms = (exp - iat) * 1000;
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  } catch {
    return null;
  }
}

/*
 * Thumbnail cache
 * ---------------
 * Home Assistant has no thumbnail endpoint for local media, so a thumbnail can only
 * be made by downloading the whole file. The card therefore does that once, scales
 * the picture down to strip size, and keeps the small result: in memory, and (unless
 * thumb_cache is false) in this browser's IndexedDB so later visits need no download.
 * Shared by every gallery-card on the page.
 */
const GC_THUMB_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const GC_THUMB_MAX_ENTRIES = 5000;
const GC_THUMB_MEM_MAX = 2000;

const gcThumbs = {
  mem: new Map(),   // key -> data URL
  _db: null,

  _open() {
    if (!this._db) {
      this._db = new Promise((resolve) => {
        try {
          const req = indexedDB.open('gallery-card', 1);
          req.onupgradeneeded = () => req.result.createObjectStore('thumbs').createIndex('t', 't');
          req.onsuccess = () => {
            const db = req.result;
            db.onversionchange = () => db.close();
            this._prune(db);
            resolve(db);
          };
          req.onerror = () => resolve(null);
          req.onblocked = () => resolve(null);
        } catch {
          resolve(null);   // storage unavailable (e.g. private mode): memory cache only
        }
      });
    }
    return this._db;
  },

  // Runs one request against the store; resolves undefined on any failure.
  _request(mode, fn) {
    return this._open().then((db) => new Promise((resolve) => {
      if (!db) { resolve(undefined); return; }
      try {
        const req = fn(db.transaction('thumbs', mode).objectStore('thumbs'));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(undefined);
      } catch {
        resolve(undefined);
      }
    }));
  },

  // Drop entries past the age limit, then the oldest ones beyond the size limit.
  _prune(db) {
    try {
      const store = db.transaction('thumbs', 'readwrite').objectStore('thumbs');
      const byAge = store.index('t');
      byAge.openCursor(IDBKeyRange.upperBound(Date.now() - GC_THUMB_MAX_AGE_MS)).onsuccess = (e) => {
        const cur = e.target.result;
        if (cur) { cur.delete(); cur.continue(); }
      };
      const counted = store.count();
      counted.onsuccess = () => {
        let excess = counted.result - GC_THUMB_MAX_ENTRIES;
        if (excess <= 0) return;
        byAge.openCursor().onsuccess = (e) => {
          const cur = e.target.result;
          if (cur && excess-- > 0) { cur.delete(); cur.continue(); }
        };
      };
    } catch {}
  },

  _remember(key, dataUrl) {
    this.mem.delete(key);
    this.mem.set(key, dataUrl);
    if (this.mem.size > GC_THUMB_MEM_MAX) this.mem.delete(this.mem.keys().next().value);
  },

  async get(key, persist) {
    const hit = this.mem.get(key);
    if (hit || !persist) return hit;
    const rec = await this._request('readonly', (store) => store.get(key));
    if (!rec || Date.now() - rec.t > GC_THUMB_MAX_AGE_MS) return undefined;
    this._remember(key, rec.d);
    return rec.d;
  },

  put(key, dataUrl, persist) {
    this._remember(key, dataUrl);
    if (persist) this._request('readwrite', (store) => store.put({ d: dataUrl, t: Date.now() }, key));
  },

  clearPersisted() {
    return this._request('readwrite', (store) => store.clear());
  },
};

window.customCards = window.customCards || [];
window.customCards.push({
  type: "gallery-card",
  name: "Gallery Card",
  description: "Date-filtered gallery from a media source with thumbnails and preview.",
  preview: false,
});

class GalleryCard extends HTMLElement {
  static async getConfigElement() {
    return document.createElement('gallery-card-editor');
  }
  static getStubConfig() {
    return {
      media_dir: '',
      folder_pattern: 'MM-DD-YY',
      file_pattern: '^(.+)$',              // caption regex (FULL filename incl. extension)
      file_time_regex: GC_DEFAULT_TIME_REGEX, // sort key regex (FULL filename)
      thumb_height: 72,
      thumb_gap: 1,
      preview_max_height: 480,
      captions: true,
      badges: true,
      show_images: true,
      show_videos: true,
      horizontal_layout: false,   // thumbs left, preview right when true
      sidebar_width: 146,         // px, width of the left thumb column (horizontal layout)
      layout_gap: 8,              // px, gap between thumbs column and preview
      // Safety caps
      max_items: 1000,            // hard cap on items (0 = unlimited)
      page_size: 200,             // render thumbs in chunks
      thumb_cache: true,          // keep generated thumbnails in this browser
    };
  }

  constructor() {
    super();
    // Resolved-URL cache: media_content_id -> { url, freshUntil, deadAt }
    this._urlCache = new Map();
    this._urlCacheMax = 200;
    this._inflight = new Map();          // media_content_id -> pending resolve
    this._domDeadline = Infinity;        // earliest time a URL currently in the DOM gets too old
    this._deadlineTimer = null;

    // Load gate: one request at a time until Home Assistant has accepted one, then parallel
    this._waiters = [];
    this._active = 0;
    this._authOk = false;
    this._halted = false;
    this._probing = null;
    this._lastProbeOk = 0;

    this._pendingLoads = new WeakMap();  // media element -> abort fn for its in-flight load
    this._aborters = new Set();          // abort fns for off-DOM thumbnail loaders
    this._rethumbGen = -1;               // load generation that must rebuild its thumbnails
    this._followToday = true;            // picker is on "today": move with it at midnight

    // Tokens that let a newer load/preview/modal supersede an older async one
    this._gen = 0;
    this._previewToken = 0;
    this._modalToken = 0;

    this._onVisibility = () => { if (!document.hidden) this._tick(); };
  }

  connectedCallback() {
    document.addEventListener('visibilitychange', this._onVisibility);
    // HA can detach and re-attach a card; what it was showing may have aged out meanwhile
    if (this.loaded) this._tick();
  }

  disconnectedCallback() {
    document.removeEventListener('visibilitychange', this._onVisibility);
    clearTimeout(this._deadlineTimer);
    if (this.modal?.classList.contains('open')) this.closeModal();
  }

  setConfig(config) {
    if (!config.media_dir) throw new Error("Set media_dir (e.g. 'snapshots' or 'media_source/snapshots').");

    // Lovelace always passes the complete config, so replace rather than merge:
    // merging kept options alive after they were deleted from the YAML.
    this.config = { ...config };
    this.contentRoot = this._toContentId(this.config.media_dir);

    // First-time render
    if (!this.shadowRoot) {
      this.attachShadow({ mode: 'open' });
      this._render();
      this._cacheRefs();
      this._bindEvents();
    }

    // Apply visual toggles/vars on every config change
    this._applyVars();

    // Switching the thumbnail cache off also removes what it stored
    if (this.config.thumb_cache === false && !this._thumbStoreCleared) {
      this._thumbStoreCleared = true;
      gcThumbs.clearPersisted();
    } else if (this.config.thumb_cache !== false) {
      this._thumbStoreCleared = false;
    }

    // Now it's safe to add attributes (HA has already created the element)
    if (!this.hasAttribute('tabindex')) this.setAttribute('tabindex', '-1');

    // Reload only when something that affects the listing changed. Debounced, because
    // the visual editor calls setConfig on every keystroke.
    const dataSig = JSON.stringify(GC_DATA_KEYS.map(k => this.config[k]));
    const dataChanged = dataSig !== this._dataSig;
    this._dataSig = dataSig;
    if (this.loaded && dataChanged && this.datePicker?.value) {
      clearTimeout(this._configTimer);
      this._configTimer = setTimeout(() => this.loadForSelectedDate(), 250);
    }
  }

_render() {
  this.shadowRoot.innerHTML = `
  <style>
    :host { display:block; }
    .card {
      background: var(--ha-card-background, var(--card-background-color, white));
      border-radius: var(--ha-card-border-radius, 12px);
      box-shadow: var(--ha-card-box-shadow, none);
      padding: var(--ha-card-padding, 16px);
      color: var(--primary-text-color);
    }
  
    .toolbar { display:flex; align-items:center; justify-content:space-between; margin-bottom:4px; }
    .date-picker { margin:0; }
    .refresh-btn { border:none; background:transparent; cursor:pointer; font-size:18px; line-height:1; padding:0 4px; opacity:.8; }
    .refresh-btn:hover { opacity:1; }
  
    /* Thumbs (tight, theme-friendly) */
    .thumb-row { display:flex; overflow-x:auto; gap:var(--gc-thumb-gap, 1px); padding:2px 0; }
    .thumb { position:relative; margin:0; padding:0; line-height:0; }
    .thumb img, .thumb video {
      height: var(--gc-thumb-h, 72px);
      width: auto; display:block;
      cursor:pointer; border:1px solid transparent; border-radius:3px;
      object-fit: contain;
      background: var(--card-background-color);
    }
    .thumb.selected img, .thumb.selected video { border-color: var(--primary-color); }
    /* Reserve space until a thumb loads. Without it every unloaded thumb is ~2px wide,
       so the whole strip counts as "visible" and loads at once instead of lazily. */
    .thumb:not(.loaded) img {
      width: calc(var(--gc-thumb-h, 72px) * 4 / 3);
      background: var(--secondary-background-color, rgba(127,127,127,.15));
    }

    .notice {
      margin: 0 0 6px; padding: 8px 10px; border-radius: 6px;
      font-size: 13px; line-height: 1.35;
      color: var(--primary-text-color);
      background: rgba(219, 68, 55, .15);
      border: 1px solid var(--error-color, #db4437);
    }

    /* Prevent body scroll jump while loading thumbs */
    .thumb-row, .preview-container, .content { overflow-anchor: none; }
  
    /* Type badge (thumb) */
    .badge {
      position:absolute; top:2px; right:2px;
      background:rgba(0,0,0,.65); color:#fff; font-size:10px; padding:2px 5px; border-radius:10px; line-height:1;
      pointer-events:none;
    }
  
    /* Caption overlay (thumb) */
    .thumb-cap {
      position:absolute; left:2px; bottom:2px; right:auto;
      max-width:80px;
      background:rgba(0,0,0,.55); color:#fff;
      font-size:9px; line-height:1.1;
      padding:1px 3px; border-radius:3px;
      overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
      pointer-events:none;
    }
  
    /* Preview */
    .preview-container {
      position: relative;
      display: flex;
      align-items: center;
      justify-content: center;
      max-height: var(--gc-preview-max-h, 480px);
      overflow: hidden;
      /* also acts as flex item when horizontal */
      flex: 1 1 auto;
      min-width: 0;
    }
  
    .preview-slot {
      position:relative;
      width:100%;
      height:auto;
      display:flex;
      align-items:center;
      justify-content:center;
    }
  
    .preview-media {
      max-width: 100%;
      max-height: var(--gc-preview-max-h, 480px);
      width: auto; height: auto;
      object-fit: contain; display:block;
      border-radius: var(--ha-card-border-radius, 12px);
      background: var(--card-background-color);
    }
    .preview-media.image, .preview-media.video { cursor:zoom-in; }
  
    /* Empty placeholder */
    .preview-empty {
      width: 100%;
      height: auto;
      display: flex;
      align-items: center;
      justify-content: center;
      color: var(--secondary-text-color);
      opacity: 0.7;
      user-select: none;
      max-height: 100%;
    }
  
    /* Badge + caption (preview) */
    .preview-badge {
      position:absolute; right:8px; bottom:8px;
      background:rgba(0,0,0,.65); color:#fff; font-size:12px; padding:3px 7px; border-radius:12px; line-height:1;
      z-index:2; pointer-events:none;
    }
    .preview-cap {
      position:absolute; left:8px; bottom:8px; right:60px;
      background:rgba(0,0,0,.55); color:#fff;
      font-size:12px; line-height:1.2;
      padding:3px 6px; border-radius:6px;
      overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
      z-index:2; pointer-events:none;
    }
  
    /* Prev/Next */
    .nav-btn {
      position:absolute; top:8px; padding:6px 10px; background:rgba(0,0,0,.55);
      color:#fff; border:none; border-radius:6px; cursor:pointer; font-size:14px; line-height:1; user-select:none; z-index:3;
    }
    .nav-prev { left:8px; }
    .nav-next { right:8px; }
  
    /* Modal */
    .modal { display:none; position:fixed; z-index:9999; inset:0; background:rgba(0,0,0,.9); }
    .modal.open { display:block; }
    .modal-content { position:absolute; top:50%; left:50%; transform:translate(-50%,-50%); max-width:95vw; max-height:90vh; }
    .modal-media { position: relative; z-index: 1; }
    .modal-content img, .modal-content video { width:100%; height:auto; max-height:85vh; object-fit:contain; }
    .modal-caption { color:#ccc; text-align:center; margin-top:8px; font-size:14px; }
    .modal-close { position:absolute; z-index: 2; top:10px; right:14px; font-size:28px; color:#fff; cursor:pointer; user-select:none; pointer-events:auto; }
  
    /* Toggles */
    :host([data-caps-off]) .thumb-cap,
    :host([data-caps-off]) .preview-cap { display:none; }
    :host([data-badges-off]) .badge,
    :host([data-badges-off]) .preview-badge { display:none; }
  
    /* Content wrapper controls vertical vs horizontal layout */
    .content { display: block; }
  
    /* Horizontal: thumbs as a vertical sidebar, preview on the right */
    :host([data-horizontal]) .content {
      display: flex;
      gap: var(--gc-layout-gap, 8px);
      align-items: stretch;
    }
  
    /* Horizontal mode: thumbs column */
    :host([data-horizontal]) .thumb-row {
      flex-direction: column;
      width: var(--gc-sidebar-w, 120px);
      flex: 0 0 var(--gc-sidebar-w, 120px);
      overflow-y: auto;
      overflow-x: hidden;
      max-height: var(--gc-preview-max-h, 480px);
      padding: 0;
    }
  
    /* Horizontal: preview flexes and has a concrete height to scale against */
    :host([data-horizontal]) .preview-container {
      flex: 1 1 auto;
      min-width: 0;
      height: var(--gc-preview-max-h, 480px);
      max-height: var(--gc-preview-max-h, 480px);
      display: flex;
      align-items: center;
      justify-content: center;
    }
    :host([data-horizontal]) .preview-slot {
      width: 100%;
      height: 100%;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    :host([data-horizontal]) .preview-media {
      max-width: 100%;
      max-height: var(--gc-preview-max-h, 480px);
    }
  
    /* Thumbs strip baseline height */
    .thumb-row {
      min-height: var(--gc-thumb-h, 72px);
      overflow-x: scroll;
    }
    :host([data-horizontal]) .thumb-row {
      max-height: var(--gc-preview-max-h, 480px);
      min-height: var(--gc-preview-max-h, 480px);
      overflow-y: scroll;
    }
  
    .content { scrollbar-gutter: stable both-edges; }
  
    .thumb-row:empty::before {
      content: 'No media for this date';
      display: inline-flex;
      align-items: center;
      height: var(--gc-thumb-h, 72px);
      padding: 0 8px;
      color: var(--secondary-text-color);
      opacity: 0.7;
    }
    
    :host([data-empty]) .nav-btn { 
      display: none; 
    }
    :host([data-single]) .nav-btn { 
      display: none; 
    }
  </style>

    <ha-card class="card">
      <div class="toolbar">
        <input type="date" class="date-picker" />
        <button class="refresh-btn" title="Refresh" aria-label="Refresh">↻</button>
      </div>
      <div class="notice" role="alert" hidden></div>

      <div class="content">
        <div class="thumb-row"></div>
      
        <div class="preview-container">
          <button class="nav-btn nav-prev" title="Previous" aria-label="Previous">&laquo; Prev</button>
          <div class="preview-slot"></div>
          <button class="nav-btn nav-next" title="Next" aria-label="Next">Next &raquo;</button>
        </div>
      </div>

      <div class="modal" role="dialog" aria-modal="true" aria-hidden="true">
        <div class="modal-content">
          <span class="modal-close" aria-label="Close">&times;</span>
          <div class="modal-media"></div>
          <div class="modal-caption"></div>
        </div>
      </div>
    </ha-card>
  `;
}

  _cacheRefs() {
    this.datePicker = this.shadowRoot.querySelector('.date-picker');
    this.refreshBtn = this.shadowRoot.querySelector('.refresh-btn');
    this.notice = this.shadowRoot.querySelector('.notice');
    this.thumbRow = this.shadowRoot.querySelector('.thumb-row');
    this.previewSlot = this.shadowRoot.querySelector('.preview-slot');
    this.prevBtn = this.shadowRoot.querySelector('.nav-prev');
    this.nextBtn = this.shadowRoot.querySelector('.nav-next');

    this.modal = this.shadowRoot.querySelector('.modal');
    this.modalMedia = this.shadowRoot.querySelector('.modal-media');
    this.modalCaption = this.shadowRoot.querySelector('.modal-caption');
    this.modalClose = this.shadowRoot.querySelector('.modal-close');
  }

  _bindEvents() {
    if (this._eventsBound) return;
    this._eventsBound = true;

    this.prevBtn.addEventListener('click', () => this.changeItem(-1));
    this.nextBtn.addEventListener('click', () => this.changeItem(1));
    // Manual refresh always fetches new signed URLs and rebuilds cached thumbnails
    this.refreshBtn.addEventListener('click', () => this.loadForSelectedDate({ fresh: true, keepSelection: true, rethumb: true }));
    this.datePicker.addEventListener('change', () => {
      // Keep following the calendar only while the user leaves the picker on today
      this._followToday = this.datePicker.value === this._todayInput();
      this.loadForSelectedDate();
    });

    // Thumb click via delegation
    this.thumbRow.addEventListener('click', (e) => {
      const fig = e.target.closest('.thumb');
      if (!fig) return;
      const idx = Number(fig.dataset.index);
      if (!Number.isInteger(idx)) return;
      this.showItem(idx);
    });

    this.thumbRow.addEventListener('keydown', (e) => {
      const fig = e.target.closest('.thumb');
      if (!fig) return;
      if (e.key === 'Enter' || e.key === ' ' || e.code === 'Space') {
        e.preventDefault();
        const idx = Number(fig.dataset.index);
        if (Number.isInteger(idx)) this.showItem(idx);
      }
    });
    
    // Modal close
    this.modal.addEventListener('click', (e) => {
      if (e.target === this.modal) this.closeModal(); // backdrop
    });
    this.modalClose.addEventListener('click', (e) => {
      e.stopPropagation();
      this.closeModal();
    });

    // Keyboard in modal. Listen on the host, not the shadow root: openModal() focuses
    // the host, and key events targeted at the host never pass through its shadow root.
    this.addEventListener('keydown', (e) => {
      if (!this.modal.classList.contains('open')) return;
      if (e.key === 'Escape') this.closeModal();
      if (e.key === 'ArrowLeft') this.changeItem(-1);
      if (e.key === 'ArrowRight') this.changeItem(1);
    });
  }

  _toContentId(input) {
    let id = String(input || '').trim().replace(/\/+$/, '');
    if (!id) return '';
    if (id.startsWith('media-source://')) return id;
    if (id.startsWith('media_source/')) return `media-source://${id}`;
    return `media-source://media_source/${id}`;
  }

  _applyVars() {
    const c = this.config || {};
    const px = (v, def) => {
      const n = Number(v);
      return Number.isFinite(n) ? `${n}px` : `${def}px`;
    };
    this.style.setProperty('--gc-thumb-h', px(c.thumb_height, 72));
    this.style.setProperty('--gc-thumb-gap', px(c.thumb_gap, 1));
    this.style.setProperty('--gc-preview-max-h', px(c.preview_max_height, 480));
    this.toggleAttribute('data-caps-off', c.captions === false);
    this.toggleAttribute('data-badges-off', c.badges === false);
    this.style.setProperty('--gc-sidebar-w', px(c.sidebar_width ?? 146, 146));
    this.style.setProperty('--gc-layout-gap', px(c.layout_gap ?? 8, 8));
    this.toggleAttribute('data-horizontal', !!c.horizontal_layout);
  }

  set hass(hass) {
    // Keep the latest hass object rather than the first one we were handed
    this.hassInstance = hass;
    if (!this.loaded) {
      this.loaded = true;
      if (this.datePicker) this.datePicker.value = this._todayInput();
      this.loadForSelectedDate();
    }
  }

  _todayInput() {
    return this._formatDateInput(new Date());
  }

  _msToMidnight() {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1) - now;
  }

  _formatDateInput(dt) {
    const yyyy = dt.getFullYear();
    const mm = String(dt.getMonth()+1).padStart(2,'0');
    const dd = String(dt.getDate()).padStart(2,'0');
    return `${yyyy}-${mm}-${dd}`;
  }

  _folderFromDateInput() {
    const v = this.datePicker?.value;
    if (!v) return null;
    const [yyyy, mm, dd] = v.split('-').map(Number);
    const yy = String(yyyy % 100).padStart(2,'0');
    const pattern = (this.config.folder_pattern || 'MM-DD-YY');
    return pattern
      .replace(/YYYY/g, String(yyyy))
      .replace(/YY/g, yy)
      .replace(/MM/g, String(mm).padStart(2,'0'))
      .replace(/DD/g, String(dd).padStart(2,'0'));
  }

  _compileRe(str) {
    try { return new RegExp(str); }
    catch { return /^(.*)$/; }
  }

  async loadForSelectedDate(opts) {
    const folder = this._folderFromDateInput();
    if (!folder) return;
    await this._loadFolder(folder, opts);
  }

  /* ---------- Signed URL cache ---------- */

  // Resolve a media_content_id to a URL that is safe to hand to a media element now.
  async _resolve(id) {
    const hit = this._urlCache.get(id);
    if (hit && Date.now() < hit.freshUntil) {
      this._noteDeadline(hit.deadAt);
      return hit.url;
    }
    this._urlCache.delete(id);

    let pending = this._inflight.get(id);
    if (!pending) {
      pending = this.hassInstance.callWS({
        type: "media_source/resolve_media",
        media_content_id: id
      }).then((resolved) => {
        const now = Date.now();
        const lifetime = gcSignedLifetimeMs(resolved.url);
        const entry = {
          url: resolved.url,
          // Reuse for only part of the lifetime: a video element keeps requesting
          // ranges from its URL for as long as it is being watched.
          freshUntil: now + (lifetime ? Math.min(lifetime / 2, GC_URL_MAX_REUSE_MS) : GC_URL_UNKNOWN_REUSE_MS),
          // When elements already showing this URL must be rebuilt (10% before expiry)
          deadAt: lifetime && lifetime >= GC_MIN_REFRESH_LIFETIME_MS ? now + lifetime * 0.9 : Infinity,
        };
        this._urlCache.set(id, entry);
        if (this._urlCache.size > this._urlCacheMax) {
          this._urlCache.delete(this._urlCache.keys().next().value);
        }
        return entry;
      }).finally(() => this._inflight.delete(id));
      this._inflight.set(id, pending);
    }
    const entry = await pending;
    this._noteDeadline(entry.deadAt);
    return entry.url;
  }

  _noteDeadline(deadAt) {
    if (deadAt >= this._domDeadline) return;
    this._domDeadline = deadAt;
    this._armTick();
  }

  // One housekeeping timer covers both "URLs on screen are about to expire" and
  // "it is now tomorrow". It wakes at least every few minutes and compares wall-clock
  // time, because a single long timeout fires late after the device sleeps.
  _armTick(delay) {
    clearTimeout(this._deadlineTimer);
    if (!this.isConnected || !this.loaded) return;
    const toDeadline = Math.max(this._domDeadline - Date.now(), 0);   // Infinity when nothing is on screen
    const wait = delay ?? Math.min(toDeadline, this._msToMidnight() + 1000, GC_STALE_CHECK_MS);
    this._deadlineTimer = setTimeout(() => this._tick(), wait);
  }

  _tick() {
    if (!this.loaded || !this.isConnected) return;
    const today = this._todayInput();
    const rolledOver = this._followToday && !!this.datePicker && this.datePicker.value !== today;
    const stale = Date.now() >= this._domDeadline;
    if (!rolledOver && !stale) { this._armTick(); return; }
    if (this.modal?.classList.contains('open')) { this._armTick(60000); return; }   // don't interrupt playback
    if (rolledOver) {
      // Midnight passed while the picker was on "today": move to the new day
      this.datePicker.value = today;
      this.loadForSelectedDate();
    } else {
      // Rebuild with new signed URLs before the ones on screen expire
      this.loadForSelectedDate({ fresh: true, keepSelection: true });
    }
  }

  /* ---------- Load gate + failure breaker ---------- */

  // Runs fn while holding a load slot. Only one slot exists until a media request
  // has succeeded, so an auth problem costs one failed request instead of a burst.
  async _withSlot(fn, priority = false) {
    await new Promise((res) => {
      if (priority) this._waiters.unshift(res); else this._waiters.push(res);
      this._pump();
    });
    try {
      return await fn();
    } finally {
      this._active--;
      this._pump();
    }
  }

  _pump() {
    const limit = this._authOk ? GC_PARALLEL_LOADS : 1;
    while (this._active < limit && this._waiters.length) {
      this._active++;
      this._waiters.shift()();
    }
  }

  // Resolves 'ok' | 'error' | 'timeout' | 'aborted' for a media element about to get a src.
  _awaitLoad(el) {
    const okEvent = el.tagName === 'VIDEO' ? 'loadedmetadata' : 'load';
    return new Promise((resolve) => {
      let timer = 0;
      const done = (result) => {
        clearTimeout(timer);
        el.removeEventListener(okEvent, onOk);
        el.removeEventListener('error', onErr);
        this._pendingLoads.delete(el);
        resolve(result);
      };
      const onOk = () => done('ok');
      const onErr = () => done('error');
      el.addEventListener(okEvent, onOk);
      el.addEventListener('error', onErr);
      timer = setTimeout(() => done('timeout'), GC_LOAD_TIMEOUT_MS);
      this._pendingLoads.set(el, () => done('aborted'));
    });
  }

  // Point el at url and wait for the outcome, feeding it to the breaker.
  async _loadInto(el, url, item) {
    const outcome = this._awaitLoad(el);
    el.src = url;
    const result = await outcome;
    if (result === 'ok') this._onMediaOk();
    else if (result === 'error') await this._onMediaError(item, url);
    return result;
  }

  _onMediaOk() {
    if (this._authOk) return;
    this._authOk = true;
    this._pump();
  }

  // A media element failed. That may be a bad file or a rejected signature, and the
  // element can't tell us which. Never retry the URL; ask the server once instead.
  async _onMediaError(item, url) {
    if (item) this._urlCache.delete(item.id);
    let sameOrigin = false;
    try { sameOrigin = new URL(url, location.href).origin === location.origin; } catch {}
    if (!sameOrigin) return;                              // not Home Assistant's auth
    // One probe at a time; a verdict reached while we waited may settle ours too
    while (this._probing) await this._probing;
    if (this._halted) return;
    if (Date.now() - this._lastProbeOk < 60000) return;   // auth just verified: it's the file
    this._probing = this._probe(url).finally(() => { this._probing = null; });
    await this._probing;
  }

  async _probe(url) {
    const gen = this._gen;
    const ac = new AbortController();
    let status = 0;
    try {
      const resp = await fetch(url, {
        headers: { Range: 'bytes=0-0' },
        cache: 'no-store',
        credentials: 'same-origin',
        signal: ac.signal,
      });
      status = resp.status;
    } catch {
      // Network failure: no verdict either way
    } finally {
      ac.abort();   // headers are all we need
    }
    if (gen !== this._gen) return;
    if (status === 401 || status === 403) {
      this._halt(status);
    } else if (status >= 200 && status < 300) {
      this._lastProbeOk = Date.now();
      this._onMediaOk();
    }
  }

  // Home Assistant rejected a signed URL. Every further rejection counts towards an
  // IP ban, so stop requesting media until the user explicitly retries.
  _halt(status) {
    this._halted = true;
    this._urlCache.clear();
    this._abortLoads();
    if (this.notice) {
      this.notice.textContent =
        `Home Assistant rejected a media request (HTTP ${status}). Loading is paused so that ` +
        `repeated failures can't trigger an IP ban. Press ↻ to try again.`;
      this.notice.hidden = false;
    }
    console.warn(`[gallery-card] media request rejected with HTTP ${status}; loading paused`);
  }

  _abortLoads() {
    for (const abort of [...this._aborters]) abort();
    for (const root of [this.thumbRow, this.previewSlot, this.modalMedia]) {
      root?.querySelectorAll('video, img').forEach((el) => this._pendingLoads.get(el)?.());
    }
  }

  /* ---------- Folder loading ---------- */

  async _loadFolder(folderName, { fresh = false, keepSelection = false, rethumb = false } = {}) {
    const gen = ++this._gen;
    if (rethumb) this._rethumbGen = gen;
    const keepId = keepSelection ? this.items?.[this.currentIndex]?.id : null;

    if (this.modal?.classList.contains('open')) this.closeModal();
    if (fresh) this._urlCache.clear();
    this._halted = false;
    this._authOk = false;
    this._lastProbeOk = 0;
    this._domDeadline = Infinity;
    this._armTick();
    if (this.notice) this.notice.hidden = true;

    let resp = null;
    try {
      resp = await this.hassInstance.callWS({
        type: "media_source/browse_media",
        media_content_id: `${this.contentRoot}/${folderName}`
      });
    } catch (err) {
      console.warn('[gallery-card] browse_media failed:', err);
    }
    if (gen !== this._gen) return;   // a newer load started while we waited

    const children = resp?.children ?? [];
    const mediaItems = children.filter(item => {
      const t = item.media_content_type || '';
      return t.startsWith('image/') || t.startsWith('video/');
    });

    const fileCaptionRe = this._compileRe(this.config.file_pattern || '^(.*)$');
    // Default accepts HH:MM:SS, HH_MM_SS or HH-MM-SS
    const timeRe = this._compileRe(this.config.file_time_regex || GC_DEFAULT_TIME_REGEX);

    // Parse only — do not resolve here
    const parsed = mediaItems.map((item) => {
      const isVideo = (item.media_content_type || '').startsWith('video/');
      // Prefer the actual filename from the media_content_id; fall back to title
      const fileFromId = (item.media_content_id.split('/').pop() || '').trim();
      const titleStr = (item.title && String(item.title).trim()) || '';
      const fullName = fileFromId || titleStr;

      const capMatch = fullName.match(fileCaptionRe);
      const caption = (capMatch && capMatch[1]) ? capMatch[1] : (titleStr || fileFromId || '');

      const sortMatch = fullName.match(timeRe);
      const sortKey = (sortMatch && sortMatch[1]) ? sortMatch[1] : '';

      return {
        id: item.media_content_id,
        title: caption,
        isVideo,
        _original: fullName,
        _full: fullName,
        _sortKey: sortKey,
      };
    });

    const showImages = this.config.show_images !== false;
    const showVideos = this.config.show_videos !== false;
    let filtered = parsed.filter(it => it.isVideo ? showVideos : showImages);

    // Newest first: primary by extracted time key; fallback to filename/ID descending
    filtered.sort((a, b) => {
      const ak = a._sortKey || '';
      const bk = b._sortKey || '';
      const byTime = bk.localeCompare(ak);
      if (byTime !== 0) return byTime;
      return (b._full || '').localeCompare(a._full || '');
    });

    // Safety cap, applied after sorting so the newest items are the ones kept
    const cap = Number(this.config.max_items ?? 1000);
    if (cap > 0 && filtered.length > cap) {
      console.info(`[gallery-card] showing the newest ${cap} of ${filtered.length} items (max_items)`);
      filtered = filtered.slice(0, cap);
    }

    this.items = filtered;
    this.toggleAttribute('data-single', this.items.length === 1);
    // Default to newest (index 0 after sort) unless asked to stay on the current item
    const keptIndex = keepId ? this.items.findIndex(it => it.id === keepId) : -1;
    this.currentIndex = this.items.length ? Math.max(keptIndex, 0) : -1;

    this._renderThumbs(gen);

    // Defer initial selection/centering to avoid page scroll jumps
    const doInitialFocus = () => {
      if (gen !== this._gen) return;
      const doc   = document.scrollingElement;
      const prevX = window.scrollX;
      const prevY = doc ? doc.scrollTop : window.scrollY;

      if (this.currentIndex >= 0) {
        this.showItem(this.currentIndex);
      } else {
        this._renderPreview(null);
      }

      // Restore page scroll in case the container scroll influenced anchoring
      window.scrollTo(prevX, prevY);
    };

    // Two RAFs: wait for styles/layout to flush before centering the thumb
    requestAnimationFrame(() => requestAnimationFrame(doInitialFocus));
  }

  _cleanupMedia(container) {
    if (!container) return;
    container.querySelectorAll('video, img').forEach(el => {
      this._pendingLoads.get(el)?.();   // release the load slot it was holding
      try { el.removeAttribute('src'); } catch {}
      try { el.load && el.load(); } catch {}
    });
    container.textContent = '';
  }

  /* ---------- Thumbnails ---------- */

  _setupThumbObserver() {
    if (this._thumbObserver) return;
    const root = this.thumbRow;
    this._thumbObserver = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        const fig = e.target;
        this._thumbObserver.unobserve(fig);
        this._hydrateThumb(fig, this._gen);
      }
    }, { root, rootMargin: '200px', threshold: 0.01 });
  }

  // Height in device pixels that thumbnails are generated at
  _thumbPx() {
    const scale = Math.min(window.devicePixelRatio || 1, 2);
    return Math.max(1, Math.round((Number(this.config.thumb_height) || 72) * scale));
  }

  // Scale a loaded image or video frame down to thumbnail size. Returns a data URL,
  // or null when the browser won't let the canvas be read (cross-origin media).
  _snapshot(source, srcW, srcH) {
    try {
      const target = this._thumbPx();
      const h = srcH > 0 ? Math.min(target, srcH) : target;   // never upscale
      const w = Math.max(1, Math.round(h * (srcW || 16) / (srcH || 9)));
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      const ctx = c.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(source, 0, 0, w, h);
      return c.toDataURL('image/webp', 0.8);   // browsers without a WebP encoder return PNG
    } catch {
      return null;
    }
  }

  async _hydrateThumb(fig, gen) {
    const item = this.items?.[Number(fig.dataset.index)];
    const img = fig.querySelector('img');
    if (!item || !img) return;

    const key = `${item.id}|${this._thumbPx()}`;
    const persist = this.config.thumb_cache !== false;
    const current = () => gen === this._gen && fig.isConnected;

    // A cached thumbnail needs no request at all, so it doesn't wait for a load slot
    if (gen !== this._rethumbGen) {
      const cached = await gcThumbs.get(key, persist);
      if (!current()) return;
      if (cached) { img.src = cached; return; }
    }

    const live = () => current() && !this._halted;
    const apply = (dataUrl, directUrl) => {
      if (dataUrl) gcThumbs.put(key, dataUrl, persist);
      if (!current()) return;
      if (dataUrl) img.src = dataUrl;
      else if (directUrl) img.src = directUrl;
    };
    try {
      await this._withSlot(async () => {
        if (!live()) return;
        const url = await this._resolve(item.id);
        if (!live()) return;
        if (item.isVideo) await this._videoThumb(url, item, apply);
        else await this._imageThumb(url, item, apply);
      });
    } catch {
      // resolve failed: leave the placeholder
    }
  }

  // Download an image off-DOM, hand its scaled-down copy to apply(), then let the
  // full-size picture go so the strip doesn't hold hundreds of decoded originals.
  async _imageThumb(url, item, apply) {
    const full = new Image();
    full.decoding = 'async';
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      this._aborters.delete(abort);
      full.removeAttribute('src');
    };
    const abort = () => { this._pendingLoads.get(full)?.(); finish(); };
    const snap = () => {
      if (done) return;
      // If the canvas can't be read, fall back to showing the (already fetched) file itself
      apply(this._snapshot(full, full.naturalWidth, full.naturalHeight), url);
      finish();
    };
    this._aborters.add(abort);

    const result = await this._loadInto(full, url, item);
    if (result === 'ok') {
      snap();
    } else if (result === 'timeout') {
      // Big file on a slow link: give the slot back and finish when the download lands
      full.addEventListener('load', snap, { once: true });
      full.addEventListener('error', finish, { once: true });
    } else {
      finish();
    }
  }

  // Snapshot a frame of a video and hand it to apply(). On any failure the thumb
  // keeps its placeholder; the URL is never requested a second time.
  _videoThumb(url, item, apply) {
    return new Promise((resolve) => {
      const v = document.createElement('video');
      v.preload = 'metadata';
      v.muted = true;
      v.playsInline = true;
      v.crossOrigin = 'anonymous';

      let settled = false;
      let timer = 0;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this._aborters.delete(finish);
        try { v.removeAttribute('src'); v.load(); } catch {}
        resolve();
      };
      this._aborters.add(finish);
      timer = setTimeout(finish, GC_LOAD_TIMEOUT_MS);

      v.addEventListener('loadedmetadata', () => { if (!settled) this._onMediaOk(); }, { once: true });
      v.addEventListener('error', () => {
        if (settled) return;
        this._onMediaError(item, url).finally(finish);
      }, { once: true });

      v.addEventListener('loadeddata', () => {
        const snap = () => {
          if (settled) return;
          apply(this._snapshot(v, v.videoWidth, v.videoHeight));
          finish();
        };
        // Seek a little way in so the frame isn't black; if the seek never lands,
        // snapshot whatever frame we have rather than waiting forever.
        v.addEventListener('seeked', snap, { once: true });
        setTimeout(snap, 1500);
        try { v.currentTime = 0.1; } catch { snap(); }
      }, { once: true });

      v.src = url;
    });
  }

  _renderThumbs(gen) {
    this._setupThumbObserver();
    this._thumbObserver.disconnect();          // forget thumbs from the previous render
    for (const abort of [...this._aborters]) abort();
    this._cleanupMedia(this.thumbRow);
    this._renderThumbsChunked(0, gen);
  }

  _idle(cb) {
    const ric = (typeof window !== 'undefined') && window.requestIdleCallback;
    if (typeof ric === 'function') {
      return ric(cb, { timeout: 50 });   // correct options object
    }
    return setTimeout(cb, 0);            // fallback
  }

  _renderThumbsChunked(start, gen) {
    if (gen !== this._gen) return;       // superseded by a newer load
    const page = Number(this.config.page_size) || 200;
    const end = Math.min(start + page, this.items.length);
    const frag = document.createDocumentFragment();
    const figs = [];

    for (let i = start; i < end; i++) {
      const item = this.items[i];
      const fig = document.createElement('div');
      fig.className = 'thumb';
      fig.dataset.index = String(i);
      fig.title = item._original || item.title;
      if (i === this.currentIndex) fig.classList.add('selected');

      // a11y
      fig.tabIndex = 0;
      fig.setAttribute('role', 'button');
      fig.setAttribute('aria-label', `${item.isVideo ? 'Video' : 'Image'}: ${item.title}`);

      // No loading="lazy": the IntersectionObserver already decides when to load,
      // and a deferred load would sit on a load slot.
      const img = document.createElement('img');
      img.decoding = 'async';
      img.alt = '';
      img.addEventListener('load', () => fig.classList.add('loaded'));
      fig.appendChild(img);

      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = item.isVideo ? '▶' : '🖼';
      fig.appendChild(badge);

      const cap = document.createElement('span');
      cap.className = 'thumb-cap';
      cap.textContent = item.title;
      fig.appendChild(cap);

      frag.appendChild(fig);
      figs.push(fig);
    }

    this.thumbRow.appendChild(frag);
    for (const fig of figs) this._thumbObserver.observe(fig);

    if (end < this.items.length) {
      this._idle(() => this._renderThumbsChunked(end, gen));
    }
  }

  /* ---------- Preview ---------- */

  async _renderPreview(item) {
    const token = ++this._previewToken;
    const live = () => token === this._previewToken && !this._halted;
    this._cleanupMedia(this.previewSlot);

    const showMessage = (text) => {
      this._cleanupMedia(this.previewSlot);
      const msg = document.createElement('div');
      msg.className = 'preview-empty';
      msg.textContent = text;
      this.previewSlot.appendChild(msg);
    };

    if (!item) {
      this.setAttribute('data-empty', '');
      showMessage('Nothing to show for this date');
      return;
    }
    this.removeAttribute('data-empty');

    let mediaEl;
    if (item.isVideo) {
      mediaEl = document.createElement('video');   // only one video alive here
      mediaEl.className = 'preview-media video';
      mediaEl.muted = true; mediaEl.playsInline = true; mediaEl.preload = 'metadata';
    } else {
      mediaEl = document.createElement('img');
      mediaEl.className = 'preview-media image';
      mediaEl.decoding = 'async';
      mediaEl.alt = item.title || '';
    }
    mediaEl.addEventListener('click', () => this.openModal());
    this.previewSlot.appendChild(mediaEl);

    const badge = document.createElement('span');
    badge.className = 'preview-badge';
    badge.textContent = item.isVideo ? '▶' : '🖼';
    this.previewSlot.appendChild(badge);

    const pcap = document.createElement('span');
    pcap.className = 'preview-cap';
    pcap.textContent = item.title || '';
    this.previewSlot.appendChild(pcap);

    let result = 'aborted';
    try {
      // Priority: the preview is what the user asked for; don't queue it behind thumbs
      result = await this._withSlot(async () => {
        if (!live()) return 'aborted';
        const url = await this._resolve(item.id);
        if (!live()) return 'aborted';
        return this._loadInto(mediaEl, url, item);
      }, true);
    } catch {
      result = 'error';
    }
    if (result === 'error' && token === this._previewToken) showMessage('Failed to load media');
  }

  _highlightThumb(index) {
    this.thumbRow.querySelectorAll('.thumb').forEach((el, i) => {
      el.classList.toggle('selected', i === index);
    });
  }

  _scrollThumbIntoView(index) {
    const el = this.thumbRow?.querySelector(`.thumb[data-index="${index}"]`);
    if (!el || !this.thumbRow) return;

    const horizontalLayout = this.hasAttribute('data-horizontal');
    // Compute target scroll position without affecting the document scroll
    if (horizontalLayout) {
      // vertical list, scrollTop to center
      const rowRect = this.thumbRow.getBoundingClientRect();
      const elRect  = el.getBoundingClientRect();
      const delta   = (elRect.top + elRect.height / 2) - (rowRect.top + rowRect.height / 2);
      this.thumbRow.scrollTo({ top: this.thumbRow.scrollTop + delta, behavior: 'smooth' });
    } else {
      // horizontal strip, scrollLeft to center
      const rowRect = this.thumbRow.getBoundingClientRect();
      const elRect  = el.getBoundingClientRect();
      const delta   = (elRect.left + elRect.width / 2) - (rowRect.left + rowRect.width / 2);
      this.thumbRow.scrollTo({ left: this.thumbRow.scrollLeft + delta, behavior: 'smooth' });
    }
  }

  showItem(index) {
    if (!this.items || !this.items.length) return;
    const len = this.items.length;
    const clamped = ((index % len) + len) % len;
    this.currentIndex = clamped;
    this._renderPreview(this.items[this.currentIndex]);
    // Prev/next (buttons or arrow keys) while the modal is open must change the modal too
    if (this.modal.classList.contains('open')) this._renderModal();
    this._highlightThumb(this.currentIndex);
    this._scrollThumbIntoView(this.currentIndex);
  }

  changeItem(step) {
    if (!this.items || !this.items.length) return;
    this.showItem((this.currentIndex ?? 0) + step);
  }

  /* ---------- Modal ---------- */

  openModal() {
    if (this.currentIndex == null || this.currentIndex < 0) return;
    if (!this.items?.[this.currentIndex]) return;

    this._lastFocus = document.activeElement;
    this.modal.classList.add('open');
    this.modal.setAttribute('aria-hidden', 'false');
    this.focus();
    this._renderModal();
  }

  async _renderModal() {
    const token = ++this._modalToken;
    const live = () => token === this._modalToken && !this._halted;
    const item = this.items?.[this.currentIndex];

    this._cleanupMedia(this.modalMedia);
    this.modalCaption.textContent = item?.title || '';
    if (!item) return;

    let el;
    if (item.isVideo) {
      el = document.createElement('video');
      el.controls = true;
      el.autoplay = true;
      el.playsInline = true;
    } else {
      el = document.createElement('img');
      el.decoding = 'async';
      el.alt = item.title || '';
    }
    this.modalMedia.appendChild(el);

    try {
      await this._withSlot(async () => {
        if (!live()) return;
        const url = await this._resolve(item.id);
        if (!live()) return;
        await this._loadInto(el, url, item);
      }, true);
    } catch {
      // resolve failed: the modal stays open with its caption
    }
  }

  closeModal() {
    this._modalToken++;   // cancel a modal load still in flight
    this.modal.classList.remove('open');
    this.modal.setAttribute('aria-hidden', 'true');
    this._cleanupMedia(this.modalMedia);
    if (this._lastFocus && typeof this._lastFocus.focus === 'function') {
      this._lastFocus.focus();
    } else {
      this.focus();
    }
  }

  getCardSize() { return 4; }
}

if (!customElements.get('gallery-card')) {
  customElements.define('gallery-card', GalleryCard);
}

/* ===== Visual Editor (HA-native ha-form) ===== */
class GalleryCardEditor extends HTMLElement {
  setConfig(config) {
    this._config = { ...(this._config || {}), ...(config || {}) };
    this._ensureRendered();
    this._updateFormData();
  }

  set hass(hass) {
    this._hass = hass;
    if (this._form) this._form.hass = hass;
  }

  get _default() {
    return {
      media_dir: '',
      folder_pattern: 'MM-DD-YY',
      file_pattern: '^(.*)$',
      file_time_regex: GC_DEFAULT_TIME_REGEX,
      thumb_height: 72,
      thumb_gap: 1,
      preview_max_height: 480,
      captions: true,
      badges: true,
      show_images: true,
      show_videos: true,
      horizontal_layout: false,
      sidebar_width: 146,
      layout_gap: 8,
      max_items: 1000,
      page_size: 200,
      thumb_cache: true,
    };
  }

  get _schema() {
    return [
      { name: 'media_dir', selector: { text: {} } },
      {
        name: 'folder_pattern',
        selector: { text: {} },
        help: 'Tokens: YYYY, YY, MM, DD (e.g., YYYY/MM/DD, MM-DD-YY)',
      },
      { name: 'file_pattern', selector: { text: {} }, help: 'Caption regex on FULL filename incl. extension; uses capture group 1.' },
      { name: 'file_time_regex', selector: { text: {} }, help: 'Sorting regex on FULL filename; capture group 1 is the descending sort key.' },

      { name: 'thumb_height', selector: { number: { min: 24, max: 160, mode: 'box' } } },
      { name: 'thumb_gap', selector: { number: { min: 0, max: 16, mode: 'box' } } },
      { name: 'preview_max_height', selector: { number: { min: 200, max: 1200, step: 10, mode: 'box' } } },

      { name: 'captions', selector: { boolean: {} } },
      { name: 'badges', selector: { boolean: {} } },

      { name: 'show_images', selector: { boolean: {} } },
      { name: 'show_videos', selector: { boolean: {} } },

      { name: 'horizontal_layout', selector: { boolean: {} }, help: 'Thumbs on the left, preview on the right.' },
      { name: 'sidebar_width', selector: { number: { min: 80, max: 400, mode: 'box' } } },
      { name: 'layout_gap', selector: { number: { min: 0, max: 32, mode: 'box' } } },

      { name: 'max_items', selector: { number: { min: 0, max: 100000, mode: 'box' } }, help: 'Hard cap on items to load (0 = unlimited).'},
      { name: 'page_size', selector: { number: { min: 20, max: 1000, mode: 'box' } }, help: 'Thumbs rendered per chunk for smoother performance.'},
      { name: 'thumb_cache', selector: { boolean: {} }, help: 'Keeps small thumbnails in this browser so media is not downloaded again on later visits. Turning it off deletes them.' },
    ];
  }

  _ensureRendered() {
    if (this._rendered) return;
    this._rendered = true;

    const style = document.createElement('style');
    style.textContent = `
      :host { display: block; padding: 8px 0; }
      ha-form { --mdc-text-field-fill-color: var(--card-background-color); }
    `;

    const form = document.createElement('ha-form');
    form.addEventListener('value-changed', (ev) => {
      const newConfig = ev.detail.value || {};
      this._config = { ...this._config, ...newConfig };
      this.dispatchEvent(new CustomEvent('config-changed', { detail: { config: this._config } }));
    });

    form.computeLabel = (schema) => {
      const map = {
        media_dir: 'Media directory',
        folder_pattern: 'Folder pattern (date → folder)',
        file_pattern: 'Caption regex (full filename)',
        file_time_regex: 'Sort key regex (full filename)',
        thumb_height: 'Thumbnail height (px)',
        thumb_gap: 'Thumbnail gap (px)',
        preview_max_height: 'Preview max height (px)',
        captions: 'Show captions',
        badges: 'Show type badges (🖼 / ▶)',
        show_images: 'Show pictures (images)',
        show_videos: 'Show videos',
        horizontal_layout: 'Horizontal layout (thumbs left)',
        sidebar_width: 'Sidebar width (px)',
        layout_gap: 'Layout gap (px)',
        max_items: 'Max items',
        page_size: 'Thumbs per chunk',
        thumb_cache: 'Cache thumbnails in this browser',
      };
      return map[schema.name] || schema.name;
    };
    form.computeHelper = (schema) => schema.help || undefined;

    this._form = form;
    this.append(style, form);
  }

  _updateFormData() {
    if (!this._form) return;
    const data = { ...this._default, ...(this._config || {}) };
    this._form.hass = this._hass;
    this._form.schema = this._schema;
    this._form.data = data;
  }
}
if (!customElements.get('gallery-card-editor')) {
  customElements.define('gallery-card-editor', GalleryCardEditor);
}
