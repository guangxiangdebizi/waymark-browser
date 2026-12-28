/**
 * What runs in a page to take IndexedDB apart and to put it together (#87). The browser itself reads and writes the
 * database, so it does not matter in which of its forms the files are. Between the two browsers a value is JSON: plain
 * JSON values as they are, everything else as {"~": kind, ...}; an object that was met before is a number that names it,
 * so that what is shared or refers to itself stays so. Written as text, because it runs in a page and not here.
 */
export const IDB_PAGE = String.raw`(() => {
  const done = request => new Promise((ok, no) => { request.onsuccess = () => ok(request.result); request.onerror = () => no(request.error); });
  const open = (name, version, upgrade) => new Promise((ok, no) => {
    const request = version === undefined ? indexedDB.open(name) : indexedDB.open(name, version);
    let made = false;
    request.onupgradeneeded = () => { made = true; if (upgrade) upgrade(request.result); else request.transaction.abort(); };
    request.onsuccess = () => ok(request.result);
    request.onerror = () => no(made && !upgrade ? new Error('there is no such database') : request.error);
    request.onblocked = () => no(new Error('the site is open in a tab there and holds the database'));
  });
  const drop = name => new Promise((ok, no) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => ok(); request.onerror = () => no(request.error);
    request.onblocked = () => no(new Error('the site is open in a tab there and holds the database'));
  });
  const pack = buffer => { const data = new Uint8Array(buffer); let text = ''; for (let at = 0; at < data.length; at += 32768) text += String.fromCharCode.apply(null, data.subarray(at, at + 32768)); return btoa(text); };
  const unpack = text => { const raw = atob(text), data = new Uint8Array(raw.length); for (let at = 0; at < raw.length; at++) data[at] = raw.charCodeAt(at); return data.buffer; };
  const kindOf = value => Object.prototype.toString.call(value).slice(8, -1);

  async function encode(value, met) {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
    if (value === undefined) return { '~': 'undefined' };
    if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0) ? value : { '~': 'number', v: Object.is(value, -0) ? '-0' : String(value) };
    if (typeof value === 'bigint') return { '~': 'bigint', v: String(value) };
    if (met.has(value)) return { '~': met.get(value) };
    met.set(value, met.size);
    const kind = kindOf(value);
    if (Array.isArray(value)) { const v = []; for (const key of Object.keys(value)) v.push([key, await encode(value[key], met)]); return { '~': 'array', n: value.length, v }; }
    if (kind === 'Date') return { '~': 'date', v: Number.isNaN(value.getTime()) ? null : value.getTime() };
    if (kind === 'RegExp') return { '~': 'regexp', v: value.source, f: value.flags };
    if (kind === 'Map') { const v = []; for (const [key, item] of value) v.push([await encode(key, met), await encode(item, met)]); return { '~': 'map', v }; }
    if (kind === 'Set') { const v = []; for (const item of value) v.push(await encode(item, met)); return { '~': 'set', v }; }
    if (kind === 'ArrayBuffer') return { '~': 'buffer', v: pack(value) };
    if (ArrayBuffer.isView(value)) return { '~': 'view', k: kind, v: await encode(value.buffer, met), o: value.byteOffset, n: kind === 'DataView' ? value.byteLength : value.length };
    if (kind === 'Blob' || kind === 'File') return { '~': 'blob', t: value.type, v: pack(await value.arrayBuffer()), ...(kind === 'File' ? { name: value.name, at: value.lastModified } : {}) };
    if (kind === 'Boolean' || kind === 'Number' || kind === 'String' || kind === 'BigInt') return { '~': 'boxed', v: await encode(value.valueOf(), met) };
    if (kind === 'Error') return { '~': 'error', k: value.name, v: value.message, s: value.stack };
    if (kind === 'ImageData') return { '~': 'image', w: value.width, h: value.height, v: pack(value.data.buffer) };
    if (kind === 'CryptoKey') {
      if (!value.extractable) throw new Error('a key that may not leave its browser');
      return { '~': 'key', a: await encode(value.algorithm, met), u: [...value.usages], v: await crypto.subtle.exportKey('jwk', value) };
    }
    if (kind !== 'Object') throw new Error('a value of the kind ' + kind);
    const v = [];
    for (const key of Object.keys(value)) v.push([key, await encode(value[key], met)]);
    return { '~': 'object', v };
  }

  async function decode(value, met) {
    if (value === null || typeof value !== 'object') return value;
    const kind = value['~'], known = made => { met.push(made); return made; };
    if (typeof kind === 'number') return met[kind];
    switch (kind) {
      case 'undefined': return undefined;
      case 'number': return value.v === '-0' ? -0 : Number(value.v);
      case 'bigint': return BigInt(value.v);
      case 'array': { const made = known(new Array(value.n)); for (const [key, item] of value.v) made[key] = await decode(item, met); return made; }
      case 'date': return known(new Date(value.v === null ? NaN : value.v));
      case 'regexp': return known(new RegExp(value.v, value.f));
      case 'map': { const made = known(new Map()); for (const [key, item] of value.v) made.set(await decode(key, met), await decode(item, met)); return made; }
      case 'set': { const made = known(new Set()); for (const item of value.v) made.add(await decode(item, met)); return made; }
      case 'buffer': return known(unpack(value.v));
      // The place in the list is taken before the parts are, as it was when the value was taken apart.
      case 'view': { const place = met.push(null) - 1, buffer = await decode(value.v, met); return met[place] = new globalThis[value.k](buffer, value.o, value.n); }
      case 'blob': return known(value.name === undefined ? new Blob([unpack(value.v)], { type: value.t }) : new File([unpack(value.v)], value.name, { type: value.t, lastModified: value.at }));
      case 'boxed': { const place = met.push(null) - 1; return met[place] = Object(await decode(value.v, met)); }
      case 'error': { const made = new (typeof globalThis[value.k] === 'function' ? globalThis[value.k] : Error)(value.v); made.stack = value.s; return known(made); }
      case 'image': return known(new ImageData(new Uint8ClampedArray(unpack(value.v)), value.w, value.h));
      case 'key': { const place = met.push(null) - 1, algorithm = await decode(value.a, met); return met[place] = await crypto.subtle.importKey('jwk', value.v, algorithm, true, value.u); }
      case 'object': { const made = known({}); for (const [key, item] of value.v) Object.defineProperty(made, key, { value: await decode(item, met), writable: true, enumerable: true, configurable: true }); return made; }
      default: throw new Error('a value of an unknown kind');
    }
  }

  return {
    names: async () => (await indexedDB.databases()).map(({ name }) => name),
    async shape(name) {
      const db = await open(name);
      try {
        const names = [...db.objectStoreNames], tx = names.length ? db.transaction(names) : undefined;
        return { name, version: db.version, stores: names.map(storeName => {
          const store = tx.objectStore(storeName);
          return { name: storeName, keyPath: store.keyPath, autoIncrement: store.autoIncrement, indexes: [...store.indexNames].map(index => { const { keyPath, unique, multiEntry } = store.index(index); return { name: index, keyPath, unique, multiEntry }; }) };
        }) };
      } finally { db.close(); }
    },
    /** Some records after a key: as many as ask for, whole, and the key to go on from. */
    async part({ name, store: storeName, after, count }) {
      const db = await open(name);
      try {
        const store = db.transaction(storeName).objectStore(storeName), range = after === undefined ? undefined : IDBKeyRange.lowerBound(await0(after), true);
        const [keys, values] = await Promise.all([done(store.getAllKeys(range, count)), done(store.getAll(range, count))]);
        const rows = [], left = {};
        for (let at = 0; at < keys.length; at++) {
          try { rows.push([store.keyPath === null ? await encode(keys[at], new Map()) : null, await encode(values[at], new Map())]); }
          catch (error) { left[error.message] = (left[error.message] || 0) + 1; }
        }
        return { rows, left, ...(keys.length === count ? { next: await encode(keys[keys.length - 1], new Map()) } : {}) };
      } finally { db.close(); }
    },
    async make({ name, version, stores }) {
      await drop(name);
      const db = await open(name, version, db => { for (const { name, keyPath, autoIncrement, indexes } of stores) { const store = db.createObjectStore(name, { keyPath, autoIncrement }); for (const { name, keyPath, unique, multiEntry } of indexes) store.createIndex(name, keyPath, { unique, multiEntry }); } });
      db.close();
    },
    async put({ name, store: storeName, rows }) {
      const ready = [];
      for (const [key, value] of rows) ready.push([key === null ? undefined : await decode(key, []), await decode(value, [])]);
      const db = await open(name);
      try {
        const tx = db.transaction(storeName, 'readwrite'), store = tx.objectStore(storeName);
        const ended = new Promise((ok, no) => { tx.oncomplete = () => ok(); tx.onabort = () => no(tx.error || new Error('the browser broke the write off')); });
        for (const [key, value] of ready) key === undefined ? store.put(value) : store.put(value, key);
        await ended;
      } finally { db.close(); }
    },
    drop
  };

  /** A key without waiting: a transaction ends as soon as nothing is asked of it. Keys are numbers, texts, dates, bytes and lists of them. */
  function await0(value) {
    if (value === null || typeof value !== 'object') return value;
    switch (value['~']) {
      case 'number': return value.v === '-0' ? -0 : Number(value.v);
      case 'date': return new Date(value.v);
      case 'buffer': return unpack(value.v);
      case 'array': return value.v.map(([, item]) => await0(item));
      default: throw new Error('not a key');
    }
  }
})()`;
