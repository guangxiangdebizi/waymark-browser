export function connect({ pageId, mode, img, meta, state, hold = () => {} }) {
  const path = '/api/copilot/' + pageId;
  const headers = {'x-live-view':crypto.randomUUID()};
  let ws, generation = 0, url, request = 0, fallback, polling, pulling;
  const pending = new Map();
  const post = (name, body, options) => fetch(path + name, {
    method: 'POST', headers: {...headers,'Content-Type':'application/json'}, body: JSON.stringify(body), ...options
  });

  function stop() {
    generation++;
    clearInterval(polling);
    if (fallback && mode === 'control') post('/act',{kind:'human.hold',held:false},{keepalive:true}).catch(()=>{});
    ws?.close();
    ws = undefined;
    fallback = pulling = false;
    for (const finish of pending.values()) finish(409);
    pending.clear();
    if (url) URL.revokeObjectURL(url);
    img.removeAttribute('src');
    img.onload = img.onerror = null;
    state('idle');
  }

  function fail(status) {
    stop();
    state(status === 404 ? 'closed' : 'lost');
  }

  function display(blob, serial) {
    const socket = ws;
    if (url) URL.revokeObjectURL(url);
    img.onload = () => {
      if (serial && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({displayed:serial}));
      state(fallback ? 'http' : 'live');
    };
    img.onerror = fail;
    img.src = url = URL.createObjectURL(blob);
  }

  async function pullFrame() {
    if (!fallback || pulling) return;
    const current = generation;
    pulling = true;
    try {
      const response = await fetch(path + '/frame', {cache:'no-store'});
      const blob = await response.blob();
      if (current !== generation) return;
      if (!response.ok) return fail(response.status);
      display(blob);
    } catch { if (current === generation) fail(); }
    finally { if (current === generation) pulling = false; }
  }

  async function pullMeta() {
    const current = generation;
    try {
      const response = await fetch(path + '/meta', {headers,cache:'no-store'});
      if (!response.ok) { if (current === generation) fail(response.status); return; }
      const value = await response.json();
      if (current === generation) meta(value);
    } catch { if (current === generation) fail(); }
  }

  function http() {
    fallback = true;
    let next = 0;
    polling = setInterval(() => {
      if (Date.now() >= next) { void pullMeta(); next = Date.now() + 1200; }
      void pullFrame();
    }, mode === 'view' ? 900 : 380);
    void pullFrame();
    void pullMeta();
  }

  async function start() {
    stop();
    if (document.hidden) return;
    const current = generation;
    try {
      const response = await post('/ticket', {mode}, {signal:AbortSignal.timeout(4000)});
      if (current !== generation) return;
      if (!response.ok) return [401,403].includes(response.status) ? fail() : http();
      const {ticket} = await response.json();
      if (current !== generation) return;
      const address = new URL(path + '/live/' + mode, location.href);
      address.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const socket = ws = new WebSocket(address, ['wm-live',ticket]);
      socket.binaryType = 'arraybuffer';
      let opened = false;
      const deadline = setTimeout(() => { if (!opened) socket.close(); }, 4000);
      socket.onopen = () => { opened = true; clearTimeout(deadline); };
      socket.onclose = e => {
        clearTimeout(deadline);
        if (current !== generation) return;
        ws = undefined;
        if (!opened) http();
        else fail(e.code === 4004 ? 404 : 0);
      };
      socket.onmessage = ({data}) => {
        if (current !== generation) return;
        if (typeof data === 'string') {
          const packet = JSON.parse(data);
          if (packet.meta) meta(packet.meta);
          else { hold(packet.held); pending.get(packet.request)?.(packet.status); }
          return;
        }
        const size = new DataView(data).getUint32(0);
        const header = JSON.parse(new TextDecoder().decode(new Uint8Array(data,4,size)));
        if (header.pageId !== pageId) return fail();
        display(new Blob([data.slice(4+size)], {type:'image/jpeg'}), header.serial);
      };
    } catch { if (current === generation) http(); }
  }

  async function act(body, options) {
    if (mode !== 'control') return {ok:false,status:403};
    if (fallback) {
      const response = await post('/act',body,options);
      if (response.ok) hold((await response.json()).held);
      return response;
    }
    if (ws?.readyState !== WebSocket.OPEN) return {ok:false,status:409};
    const id = ++request;
    return new Promise(resolve => {
      const timeout = setTimeout(() => fail(), body.kind === 'human.stream' ? 1500 : 17000);
      pending.set(id, status => {
        clearTimeout(timeout);
        pending.delete(id);
        resolve({ok:status === 200,status});
      });
      ws.send(JSON.stringify({...body,request:id}));
    });
  }

  return {start,stop,act,pullFrame,pullMeta,needsPolling:()=>fallback};
}
