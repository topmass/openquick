# __SITE_NAME__ – an OpenQuick site

This folder is a static website deployed with `oquick deploy` (run it from this directory).
It is served at: __SITE_URL__

OpenQuick sites are plain HTML/CSS/JS – no build step, no framework required, no server code.
Backend functionality (database, realtime, files, AI) comes from the zero-config `quick.js` API.

## Rules

- **Use relative URLs** for every asset (`css/app.css`, not `/css/app.css`). Sites can be served
  under a path prefix (`/<site>/`), and the platform automatically injects a site-root `<base>` tag
  so relative assets work from nested routes too.
- **Use `quick.route` for multi-view / detail navigation** so the browser Back/Forward buttons and
  shareable `/path` deeplinks work across subdomain, path-prefix, and `oquick dev` URL modes.
- `index.html` is the entry point (and serves extensionless SPA routes automatically unless you
  supply a custom `404.html`).
- No server-side code. Everything runs in the browser; `quick.js` is the backend.
- Files up to 95 MB each (25 MB if the platform has no R2 bucket; big files spill to R2
  automatically – no configuration needed). Don't commit `node_modules`; there is no npm here.
- Anyone with the URL can read this site and write to its database. Don't store secrets.

## The quick.js API

Include it once (note: relative path, no leading slash):

```html
<script src="__quick.js"></script>
```

Then `window.quick` provides:

### Database – Firebase-style JSON document store, namespaced to this site

```js
const posts = quick.db.collection('posts');

const doc = await posts.create({ title: 'Hello', votes: 0 });   // → {id, createdAt, updatedAt, ...}
const one = await posts.get(doc.id);
const all = await posts.list({ limit: 100, order: 'desc' });     // newest first
const some = await posts.list({ filter: { title: 'Hello' } });   // equality filters
await posts.update(doc.id, { votes: 1 });                        // shallow merge
await posts.delete(doc.id);
```

Documents are arbitrary JSON objects (max 256 KB each). `id`, `createdAt`, `updatedAt` are
reserved. Pass your own `id` to `create` for fixed keys (e.g. `{ id: 'settings', theme: 'dark' }`).

### Realtime – live updates over websockets

```js
const unsubscribe = posts.subscribe({
  onCreate: (doc) => console.log('new', doc),
  onUpdate: (doc) => console.log('changed', doc),
  onDelete: (id) => console.log('gone', id),
});
```

Events fire for every client, including the one that made the change.

### Channels – multiplayer pub/sub with presence

```js
const room = quick.channel('lobby');
room.send({ x: 10, y: 20 });                          // broadcast to everyone else
room.on('message', (data, from) => { /* from = {cid, name} */ });
room.on('presence', ({ ev, who, members }) => { /* ev: 'you' | 'join' | 'leave' */ });
room.leave();
```

### Files

```js
const { url } = await quick.files.upload(fileInput.files[0]);   // → permanent URL
```

### AI – served by Workers AI on this Cloudflare account, no API keys

```js
const text = await quick.ai.chat('Summarize this in one line: …');
const text2 = await quick.ai.chat([{ role: 'user', content: 'hi' }], { system: 'Be terse.' });
await quick.ai.chat('Tell a story', { onToken: (t) => out.append(t) });   // streaming
const { url } = await quick.ai.image('a watercolor fox');                  // generated image
```

Model selection: omit `model` for a balanced default, or pass an alias –
`{ model: 'fast' }` (cheapest, ~3× more free calls) or `{ model: 'best' }` (strong reasoning).
Any full Workers AI id like `@cf/openai/gpt-oss-120b` also works.

AI calls are rate-limited per visitor and per day across the platform – handle 429 errors
gracefully (show "AI is napping until tomorrow" rather than crashing).

### Identity

```js
const me = await quick.id();      // { id, name } – stable anonymous id per browser
quick.id.setName('Matt');         // shown to others in channels/presence
```

`me.email` is set only when the platform runs behind Cloudflare Access.

### Routing – zero-config SPA `/path` URLs, Back/Forward, and deeplinks

Never call `history.pushState(null, '', '/foo')` directly (a leading `/` drops the `/<site>` prefix
in path mode). Use `quick.route` instead:

```js
quick.route({
  '/': () => renderHome(),
  '/posts/:id': ({ params, query }) => renderPost(params.id, query.get('tab')),
  '*': ({ path }) => renderNotFound(path),
});

quick.route.go('/posts/abc');                       // pushState (auto-prefixes /<site> if needed)
quick.route.go('/posts/abc?tab=edit', { replace: true });
quick.route.back('/');                              // history.back() in-app, else fallback '/'
const { path, query, hash } = quick.route.current();
```

Plain left-clicks on same-site `<a href="posts/abc">` links are intercepted automatically while
`quick.route(...)` is active.

## Deploying

```sh
oquick deploy          # from this directory – prints the live URL
```

Deploys are diffs – only changed files upload. Redeploying overwrites the site.
