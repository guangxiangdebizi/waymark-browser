import type { Site } from './perception.js';

/** A small shop with a blog behind one account: what tasks share when they share a login (#187). */
export function sharedSite() {
  const state = { signedIn: true, drafts: { 1: 'First line', 2: 'Other draft' } as Record<string, string>, posts: [] as string[], basket: ['Paper', 'Pens'], orders: [] as string[][] };
  const page = (title: string, body: string) => `<body><title>${title}</title><nav><a href="/basket">Basket</a> <form method="post" action="/leave"><button>Sign out</button></form></nav><h1>${title}</h1>${body}</body>`;
  const go = (to: string) => ({ status: 303, headers: { location: to } });
  const site: Site = ({ method, url, body, cookie }) => {
    const { pathname } = new URL(url, 'http://site');
    if (pathname === '/enter') { state.signedIn = true; return { status: 303, headers: { location: '/', 'set-cookie': 'sid=1; Path=/; HttpOnly' } }; }
    if (!state.signedIn || !/sid=1/.test(cookie)) return { html: `<body><title>Sign in</title><form method="post" action="/enter"><input name="user" aria-label="User"><input type="password" name="pass"><button>Sign in</button></form></body>` };
    const post = method === 'POST', draft = /^\/draft\/(\d+)$/.exec(pathname)?.[1];
    if (post && pathname === '/leave') { state.signedIn = false; return { status: 303, headers: { location: '/', 'set-cookie': 'sid=; Path=/; Max-Age=0; HttpOnly' } }; }
    if (draft && post) { state.drafts[draft] = body.get('text') ?? ''; return go(pathname); }
    if (draft) return { html: page(`Draft ${draft}`, `<form method="post" action="/draft/${draft}"><textarea name="text" aria-label="Text">${state.drafts[draft]}</textarea><button>Save</button></form>`) };
    if (post && pathname === '/posts') { state.posts.push(body.get('text') ?? ''); return go('/posts'); }
    if (pathname === '/posts') return { html: page('Posts', `<ul>${state.posts.map(text => `<li>${text}</li>`).join('')}</ul>`) };
    if (pathname === '/new') return { html: page('New post', '<form method="post" action="/posts"><textarea name="text" aria-label="Text"></textarea><button>Publish</button></form>') };
    if (post && pathname === '/basket/clear') { state.basket = []; return go('/basket'); }
    if (post && pathname === '/basket/add') { state.basket.push(body.get('item') ?? ''); return go('/basket'); }
    if (pathname === '/basket') return { html: page('Basket', `<ul>${state.basket.map(item => `<li>${item}</li>`).join('')}</ul><form method="post" action="/basket/clear"><button>Empty basket</button></form><a href="/checkout">Checkout</a>`) };
    if (method === 'DELETE' && pathname === '/api/basket') { state.basket = []; return { html: 'ok' }; }
    if (pathname === '/mini') return { html: page('Mini basket', `<button onclick="fetch('/api/basket', { method: 'DELETE' })">Start over</button>`) };
    if (post && pathname === '/pay') { state.orders.push([...state.basket]); return go('/basket'); }
    if (pathname === '/checkout') return { html: page('Checkout', `<p>You pay for: ${state.basket.join(', ') || 'nothing'}</p><form method="post" action="/pay"><button>Pay now</button></form>`) };
    return { html: page('Home', '') };
  };
  return { state, site };
}
