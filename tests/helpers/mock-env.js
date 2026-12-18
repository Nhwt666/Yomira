/**
 * Lightweight, faithful in-memory test harness for Chrome MV3 APIs,
 * transactional IndexedDB (with true tx.abort() rollback), ImageBitmap/OffscreenCanvas,
 * and minimal DOM for testing overlay-renderer.js & content-main.js in Node.
 */

export function makeMockImageBytes(width = 800, height = 1200, seed = 1) {
  const buf = new Uint8Array(24);
  const view = new DataView(buf.buffer);
  // Magic header "CLIM" + width + height + seed
  buf[0] = 0x43;
  buf[1] = 0x4c;
  buf[2] = 0x49;
  buf[3] = 0x4d;
  view.setUint32(4, width);
  view.setUint32(8, height);
  view.setUint32(12, seed);
  for (let i = 16; i < 24; i++) buf[i] = (seed * 31 + i) & 0xff;
  return buf;
}

export function bytesToBase64(bytes) {
  return Buffer.from(bytes).toString('base64');
}

function parseMockImageDims(bytes) {
  if (bytes && bytes.byteLength >= 12 && bytes[0] === 0x43 && bytes[1] === 0x4c && bytes[2] === 0x49 && bytes[3] === 0x4d) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { width: view.getUint32(4), height: view.getUint32(8) };
  }
  return { width: 800, height: 1200 };
}

export function createMockIndexedDB() {
  const databases = new Map(); // dbName -> { version, stores: Map<name, { keyPath, indexes: Map<idx, prop>, data: Map<key, val> }> }

  function makeReq() {
    return { result: undefined, error: null, onsuccess: null, onerror: null };
  }

  function createBackingStore(keyPath) {
    return { keyPath, indexes: new Map(), data: new Map() };
  }

  function open(name, version = 1) {
    const req = makeReq();
    req.onupgradeneeded = null;
    queueMicrotask(() => {
      let dbState = databases.get(name);
      const needsUpgrade = !dbState || dbState.version < version;
      if (!dbState) {
        dbState = { version, stores: new Map() };
        databases.set(name, dbState);
      }

      const dbApi = {
        name,
        version,
        get objectStoreNames() {
          return {
            contains: (s) => dbState.stores.has(s)
          };
        },
        createObjectStore(storeName, opts = {}) {
          const st = createBackingStore(opts.keyPath || 'id');
          dbState.stores.set(storeName, st);
          return {
            createIndex(idxName, prop) {
              st.indexes.set(idxName, prop);
            }
          };
        },
        transaction(storeNames, mode = 'readonly') {
          const names = Array.isArray(storeNames) ? storeNames : [storeNames];
          // Stage a cloned working copy per store for true transactional rollback on tx.abort()
          const staged = new Map();
          for (const n of names) {
            const backing = dbState.stores.get(n);
            if (!backing) throw new Error(`ObjectStore not found: ${n}`);
            const copy = new Map();
            for (const [k, v] of backing.data.entries()) {
              copy.set(k, structuredClone(v));
            }
            staged.set(n, { backing, map: copy });
          }

          let aborted = false;
          let completed = false;
          let pendingOps = 0;
          let commitScheduled = false;
          let opGeneration = 0;

          const finishIfIdle = (gen) => {
            if (aborted || completed) return;
            if (pendingOps > 0 || gen !== opGeneration) {
              commitScheduled = false;
              scheduleCommit();
              return;
            }
            completed = true;
            if (mode === 'readwrite') {
              for (const { backing: b, map: m } of staged.values()) {
                b.data = m;
              }
            }
            tx.oncomplete?.();
          };

          const scheduleCommit = () => {
            if (commitScheduled || aborted || completed) return;
            commitScheduled = true;
            const gen = opGeneration;
            setImmediate(() => finishIfIdle(gen));
          };

          const tx = {
            mode,
            error: null,
            oncomplete: null,
            onerror: null,
            onabort: null,
            abort() {
              if (aborted || completed) return;
              aborted = true;
              setImmediate(() => tx.onabort?.());
            },
            objectStore(storeName) {
              const entry = staged.get(storeName);
              if (!entry) throw new Error(`Store ${storeName} not in transaction`);
              const { backing, map } = entry;

              const runOp = (fn) => {
                const opReq = makeReq();
                pendingOps++;
                opGeneration++;
                queueMicrotask(() => {
                  if (aborted) {
                    pendingOps--;
                    return;
                  }
                  try {
                    opReq.result = fn();
                    opReq.onsuccess?.({ target: opReq });
                  } catch (err) {
                    opReq.error = err;
                    opReq.onerror?.({ target: opReq });
                    tx.error = err;
                    tx.onerror?.({ target: tx });
                  } finally {
                    pendingOps--;
                    scheduleCommit();
                  }
                });
                return opReq;
              };

              const openCursorOnEntries = (entriesFn) => {
                const curReq = makeReq();
                pendingOps++;
                opGeneration++;
                let list = null;
                let idx = 0;

                const emitNext = () => {
                  opGeneration++;
                  queueMicrotask(() => {
                    if (aborted) {
                      pendingOps--;
                      return;
                    }
                    if (!list) list = entriesFn();
                    if (idx >= list.length) {
                      curReq.result = null;
                      curReq.onsuccess?.({ target: curReq });
                      pendingOps--;
                      scheduleCommit();
                      return;
                    }
                    const [k, v] = list[idx];
                    const cursor = {
                      key: k,
                      value: structuredClone(v),
                      delete() {
                        map.delete(k);
                      },
                      update(newVal) {
                        const nk = newVal[backing.keyPath];
                        map.set(nk, structuredClone(newVal));
                      },
                      continue() {
                        idx++;
                        emitNext();
                      }
                    };
                    curReq.result = cursor;
                    curReq.onsuccess?.({ target: curReq });
                  });
                };
                emitNext();
                return curReq;
              };

              return {
                get(key) {
                  return runOp(() => (map.has(key) ? structuredClone(map.get(key)) : undefined));
                },
                put(value) {
                  return runOp(() => {
                    const key = value[backing.keyPath];
                    map.set(key, structuredClone(value));
                    return key;
                  });
                },
                delete(key) {
                  return runOp(() => {
                    map.delete(key);
                  });
                },
                clear() {
                  return runOp(() => {
                    map.clear();
                  });
                },
                getAll() {
                  return runOp(() => [...map.values()].map((v) => structuredClone(v)));
                },
                count() {
                  return runOp(() => map.size);
                },
                openCursor() {
                  return openCursorOnEntries(() => [...map.entries()]);
                },
                index(idxName) {
                  const prop = backing.indexes.get(idxName);
                  return {
                    getAll(query) {
                      return runOp(() => {
                        const vals = [...map.values()].filter((v) =>
                          query === undefined ? true : v[prop] === query
                        );
                        return vals.map((v) => structuredClone(v));
                      });
                    },
                    openCursor(query) {
                      return openCursorOnEntries(() => {
                        let entries = [...map.entries()];
                        if (query !== undefined) {
                          entries = entries.filter(([, v]) => v[prop] === query);
                        }
                        entries.sort(([, a], [, b]) => {
                          const av = a[prop] ?? 0;
                          const bv = b[prop] ?? 0;
                          return av < bv ? -1 : av > bv ? 1 : 0;
                        });
                        return entries;
                      });
                    }
                  };
                }
              };
            }
          };

          // Ensure even an empty readwrite tx completes cleanly
          scheduleCommit();

          return tx;
        },
        close() {}
      };

      if (needsUpgrade) {
        dbState.version = version;
        req.result = dbApi;
        req.onupgradeneeded?.({ target: req });
      }
      req.result = dbApi;
      req.onsuccess?.({ target: req });
    });
    return req;
  }

  return {
    open,
    _databases: databases
  };
}

export function createMockCanvasGlobals() {
  class MockOffscreenCanvas {
    constructor(width, height) {
      this.width = width;
      this.height = height;
    }
    getContext() {
      const w = this.width;
      const h = this.height;
      return {
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 1,
        font: '',
        textAlign: '',
        textBaseline: '',
        fillRect() {},
        strokeRect() {},
        beginPath() {},
        ellipse() {},
        fill() {},
        stroke() {},
        fillText() {},
        drawImage() {},
        measureText(s) {
          return { width: String(s || '').length * 8 };
        },
        getImageData(_x, _y, iw, ih) {
          const rw = iw || w;
          const rh = ih || h;
          const data = new Uint8ClampedArray(rw * rh * 4).fill(255);
          return { data, width: rw, height: rh };
        }
      };
    }
    async convertToBlob() {
      return new Blob([makeMockImageBytes(this.width, this.height, 9)], { type: 'image/jpeg' });
    }
  }

  async function mockCreateImageBitmap(blob) {
    const buf = new Uint8Array(await blob.arrayBuffer());
    const { width, height } = parseMockImageDims(buf);
    return {
      width,
      height,
      closed: false,
      close() {
        this.closed = true;
      }
    };
  }

  return { MockOffscreenCanvas, mockCreateImageBitmap };
}

export function createMockChrome({
  initialStorage = {},
  grantedOrigins = ['https://cdn.example.com/*', 'https://generativelanguage.googleapis.com/*'],
  activeTabs = [{ id: 1, windowId: 10, url: 'https://reader.example.com/manga/kindaichi/chapter-1/', active: true }],
  captureDataUrl = null
} = {}) {
  const storage = new Map(Object.entries(structuredClone(initialStorage)));
  const origins = new Set(grantedOrigins);
  const tabsById = new Map(activeTabs.map((t) => [t.id, { ...t }]));
  const alarms = new Map();
  const sentTabMessages = [];

  const listeners = {
    onInstalled: [],
    onStartup: [],
    onMessage: [],
    onAlarm: [],
    onCommand: [],
    onTabRemoved: []
  };

  const mockChrome = {
    runtime: {
      id: 'comiclens-test-ext-id',
      lastError: null,
      getURL: (p) => `chrome-extension://comiclens-test-ext-id/${p}`,
      onInstalled: { addListener: (fn) => listeners.onInstalled.push(fn) },
      onStartup: { addListener: (fn) => listeners.onStartup.push(fn) },
      onMessage: { addListener: (fn) => listeners.onMessage.push(fn) },
      sendMessage(message, cb) {
        mockChrome._dispatchMessage(message, { id: mockChrome.runtime.id }).then((res) => cb?.(res));
      }
    },
    storage: {
      local: {
        accessLevel: 'TRUSTED_CONTEXTS',
        async setAccessLevel({ accessLevel }) {
          mockChrome.storage.local.accessLevel = accessLevel;
        },
        async get(key) {
          if (typeof key === 'string') {
            return storage.has(key) ? { [key]: structuredClone(storage.get(key)) } : {};
          }
          const out = {};
          for (const [k, v] of storage.entries()) out[k] = structuredClone(v);
          return out;
        },
        async set(obj) {
          for (const [k, v] of Object.entries(obj)) {
            storage.set(k, structuredClone(v));
          }
        }
      }
    },
    permissions: {
      async contains({ origins: reqOrigins = [] }) {
        return reqOrigins.every((o) => origins.has(o) || origins.has('*'));
      },
      async request({ origins: reqOrigins = [] }) {
        for (const o of reqOrigins) origins.add(o);
        return true;
      }
    },
    alarms: {
      onAlarm: { addListener: (fn) => listeners.onAlarm.push(fn) },
      create(name, info) {
        alarms.set(name, { name, ...info, createdAt: Date.now() });
      },
      clear(name) {
        alarms.delete(name);
      }
    },
    commands: {
      onCommand: { addListener: (fn) => listeners.onCommand.push(fn) }
    },
    scripting: {
      async executeScript() {
        return [{ result: true }];
      }
    },
    tabs: {
      onRemoved: { addListener: (fn) => listeners.onTabRemoved.push(fn) },
      async get(tabId) {
        return tabsById.get(tabId) || null;
      },
      async query({ active, windowId } = {}) {
        return [...tabsById.values()].filter(
          (t) => (active === undefined || t.active === active) && (windowId === undefined || t.windowId === windowId)
        );
      },
      async sendMessage(tabId, payload) {
        sentTabMessages.push({ tabId, payload });
        return { ok: true };
      },
      async captureVisibleTab() {
        if (captureDataUrl) return captureDataUrl;
        const b64 = bytesToBase64(makeMockImageBytes(1280, 1000, 77));
        return `data:image/png;base64,${b64}`;
      }
    },
    // Test helpers
    _listeners: listeners,
    _alarms: alarms,
    _origins: origins,
    _storage: storage,
    _tabsById: tabsById,
    _sentTabMessages: sentTabMessages,
    async _dispatchMessage(message, sender) {
      return new Promise((resolve) => {
        let responded = false;
        const sendResponse = (resp) => {
          if (!responded) {
            responded = true;
            resolve(resp);
          }
        };
        for (const fn of listeners.onMessage) {
          const keepAsync = fn(message, sender, sendResponse);
          if (!keepAsync && responded) break;
        }
      });
    },
    async _triggerAlarm(name) {
      for (const fn of listeners.onAlarm) {
        await fn({ name });
      }
    },
    async _triggerStartup() {
      for (const fn of listeners.onStartup) {
        await fn();
      }
    },
    async _triggerTabRemoved(tabId) {
      tabsById.delete(tabId);
      for (const fn of listeners.onTabRemoved) {
        await fn(tabId);
      }
    }
  };

  return mockChrome;
}

/**
 * Minimal DOM mock sufficient to load and execute overlay-renderer.js, floating-toolbar.js,
 * page-scanner.js, and content-main.js in Node without external dependencies.
 */
export function createMockDOM({ innerWidth = 1280, innerHeight = 1000, scrollX = 0, scrollY = 0 } = {}) {
  class MockClassList {
    constructor() {
      this._set = new Set();
    }
    add(...cls) {
      cls.forEach((c) => this._set.add(c));
    }
    remove(...cls) {
      cls.forEach((c) => this._set.delete(c));
    }
    toggle(c, force) {
      if (force === undefined) {
        if (this._set.has(c)) this._set.delete(c);
        else this._set.add(c);
      } else if (force) this._set.add(c);
      else this._set.delete(c);
    }
    contains(c) {
      return this._set.has(c);
    }
  }

  class MockElement {
    constructor(tagName) {
      this.tagName = String(tagName || 'DIV').toUpperCase();
      this.id = '';
      this.className = '';
      this.classList = new MockClassList();
      this.style = {};
      this.dataset = {};
      this.attributes = {};
      this.children = [];
      this.parentNode = null;
      this.textContent = '';
      this.title = '';
      this.value = '';
      this.checked = false;
      this.listeners = new Map();
      this._rect = { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
      this.offsetHeight = 40;
      this.shadowRoot = null;
    }
    appendChild(child) {
      if (!child) return child;
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n) this.appendChild(n);
      }
    }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentNode = null;
      this.children = [];
      this.append(...nodes);
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx !== -1) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }
    setAttribute(k, v) {
      this.attributes[k] = String(v);
    }
    getAttribute(k) {
      return this.attributes[k] ?? null;
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      this.listeners.set(
        type,
        list.filter((f) => f !== fn)
      );
    }
    dispatchEvent(event) {
      const list = this.listeners.get(event.type) || [];
      for (const fn of list) fn(event);
    }
    click() {
      this.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
    }
    getBoundingClientRect() {
      return { ...this._rect };
    }
    closest() {
      return null;
    }
    attachShadow() {
      this.shadowRoot = new MockElement('SHADOW-ROOT');
      return this.shadowRoot;
    }
    getContext() {
      return {
        font: '',
        drawImage() {},
        measureText(s) {
          return { width: String(s || '').length * 7 };
        }
      };
    }
    toDataURL() {
      return `data:image/jpeg;base64,${bytesToBase64(makeMockImageBytes(this.width || 800, this.height || 1200, 3))}`;
    }
  }

  const head = new MockElement('HEAD');
  const body = new MockElement('BODY');
  const docEl = new MockElement('HTML');
  docEl.clientWidth = innerWidth;
  docEl.appendChild(head);
  docEl.appendChild(body);

  const windowListeners = new Map();
  const mockWindow = {
    innerWidth,
    innerHeight,
    scrollX,
    scrollY,
    __COMICLENS_NS__: {},
    __COMICLENS_INJECTED__: false,
    getComputedStyle: () => ({
      paddingLeft: '0px',
      paddingRight: '0px',
      paddingTop: '0px',
      paddingBottom: '0px',
      borderLeftWidth: '0px',
      borderRightWidth: '0px',
      borderTopWidth: '0px',
      borderBottomWidth: '0px',
      objectFit: 'fill',
      objectPosition: '50% 50%'
    }),
    addEventListener(type, fn) {
      const list = windowListeners.get(type) || [];
      list.push(fn);
      windowListeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = windowListeners.get(type) || [];
      windowListeners.set(
        type,
        list.filter((f) => f !== fn)
      );
    },
    close() {}
  };

  function walkContains(root, target) {
    if (root === target) return true;
    for (const c of root.children || []) {
      if (walkContains(c, target)) return true;
    }
    return false;
  }

  function walkById(root, id) {
    if (root.id === id) return root;
    for (const c of root.children || []) {
      const found = walkById(c, id);
      if (found) return found;
    }
    return null;
  }

  function walkQuery(root, tagSet, out) {
    for (const c of root.children || []) {
      if (tagSet.has(c.tagName)) out.push(c);
      walkQuery(c, tagSet, out);
    }
  }

  const mockDocument = {
    head,
    body,
    documentElement: docEl,
    fonts: { ready: Promise.resolve() },
    createElement: (tag) => new MockElement(tag),
    createElementNS: (_ns, tag) => new MockElement(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
    contains: (el) => walkContains(docEl, el),
    getElementById: (id) => walkById(docEl, id),
    querySelectorAll(sel) {
      const tags = new Set(
        sel
          .split(',')
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean)
      );
      const out = [];
      walkQuery(docEl, tags, out);
      return out;
    },
    addEventListener() {},
    removeEventListener() {}
  };

  class MockResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  class MockIntersectionObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  class MockMutationObserver {
    observe() {}
    disconnect() {}
  }

  return {
    window: mockWindow,
    document: mockDocument,
    MockElement,
    ResizeObserver: MockResizeObserver,
    IntersectionObserver: MockIntersectionObserver,
    MutationObserver: MockMutationObserver,
    requestAnimationFrame: (cb) => {
      cb(Date.now());
      return 1;
    }
  };
}
