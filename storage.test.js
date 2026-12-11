//
// storage.test.js
//
// Tests for the platform-independent storage logic (src/js/storage.js), run
// over an in-memory stand-in for the browser: files live in a Map, synced
// writes are recorded, and feeds come from a table instead of the network.
//
const test = require('ava').default
const { parseHTML } = require('linkedom')
const storage = require('./src/js/storage')

function make(feeds = {}) {
  let files = new Map()
  return Object.assign(Object.create(storage), {
    all: {}, follows: {}, index: {}, settings: {}, updating: {}, fetched: {},
    files, updates: [], synced: [], errors: [],
    update(data) { this.updates.push(data) },
    log() {},
    decode: JSON.parse,
    error(msg) { this.errors.push(msg) },
    async localSet() {},
    async readFile(path) {
      if (!files.has(path))
        throw new Error(`${path} not found`)
      return structuredClone(files.get(path))
    },
    async writeFile(path, data) { files.set(path, structuredClone(data)) },
    async deleteFile(path) { files.delete(path) },
    async writeSynced(items, subkey, ids) { this.synced.push(ids) },
    async scrapeFeed(url) {
      let feed = feeds[url]
      return feed ? {feed: structuredClone(feed)} : {err: "This follow is temporarily down."}
    },
    dom(str) {
      return parseHTML(str).document
    }
  })
}

const post = (n, title, extra) => ({url: `https://blog.example/${n}`, title,
  publishedAt: new Date(Date.UTC(2020, 0, n)), ...extra})

test('posts that all share one title are listed by their text', async t => {
  let s = make({'https://blog.example/feed': {title: 'Blog', posts: [
    post(1, 'Status', {text: 'first thing'}), post(2, 'Status', {text: 'second thing'})]}})
  let follow = {url: 'https://blog.example/feed'}
  await s.refresh(follow, 0)
  t.deepEqual(follow.posts.map(p => p.title).sort(), ['first thing', 'second thing'])
})

test('posts with their own titles keep them', async t => {
  let s = make({'https://blog.example/feed': {title: 'Blog', posts: [
    post(1, 'One', {text: 'first thing'}), post(2, 'Two', {text: 'second thing'})]}})
  let follow = {url: 'https://blog.example/feed'}
  await s.refresh(follow, 0)
  t.deepEqual(follow.posts.map(p => p.title).sort(), ['One', 'Two'])
})

test('following the same feed twice is a conflict and keeps the first follow', async t => {
  let s = make({'https://blog.example/feed': {title: 'Blog', posts: [post(1, 'One')]}})
  await s.refresh({url: 'https://blog.example/feed', tags: ['keep'], importance: 7}, 0)
  let err = await t.throwsAsync(s.refresh({url: 'https://blog.example/feed'}, 0), {any: true})
  t.is(err.name, 'ConflictError')
  t.deepEqual(Object.values(s.all).map(f => f.tags), [['keep']])
})

test('a forced follow of a feed that is down is still saved', async t => {
  let s = make()
  let follow = {url: 'https://down.example/feed', force: true}
  await s.save(follow, 1)
  t.truthy(follow.id)
  t.is(s.all[follow.id], follow)
  t.is(s.updates.at(-1).op, 'subscription')
})

test('an unforced follow of a feed that is down reports the error', async t => {
  let s = make()
  await s.save({url: 'https://down.example/feed'}, 1)
  t.deepEqual(Object.keys(s.all), [])
  t.is(s.updates.at(-1).op, 'error')
})

test('loading posts refetches a feed file that has no details', async t => {
  let s = make({'https://blog.example/feed': {title: 'Blog', posts: [post(1, 'One')]}})
  let follow = {url: 'https://blog.example/feed'}
  await s.refresh(follow, 0)
  let path = `/feeds/${follow.id}.json`

  let old = s.files.get(path)
  delete old.details
  s.updates = []
  await s.loadPosts({id: follow.id, from: 0, to: 20}, 1)
  let load = s.updates.find(u => u.op === 'load')
  t.is(Object.keys(load.meta.details).length, 1)

  // A feed file that has gone missing is fetched again too.
  s.files.delete(path)
  s.updates = []
  await s.loadPosts({id: follow.id, from: 0, to: 20}, 1)
  t.is(s.updates.find(u => u.op === 'load').meta.posts.length, 1)
})

test('a synced deletion removes the follow and keeps its tombstone', async t => {
  let s = make({'https://blog.example/feed': {title: 'Blog', posts: [post(1, 'One')]}})
  let follow = {url: 'https://blog.example/feed'}
  await s.refresh(follow, 0)
  let id = follow.id, tombstone = {deleted: true, editedAt: new Date()}
  await s.sync({follows: {[id]: tombstone}}, 2)
  t.false(id in s.all)
  t.is(s.follows[id], tombstone)

  // A browser that never had the follow keeps the tombstone as well.
  let other = make()
  await other.sync({follows: {[id]: tombstone}}, 1)
  t.is(other.follows[id], tombstone)
})

test('an import keeps follows whose feed is down, under a normalized id', async t => {
  let s = make()
  await s.sync({follows: {'odd key': {url: 'https://down.example/feed', editedAt: new Date()}}}, 3)
  t.deepEqual(Object.values(s.all).map(f => f.url), ['https://down.example/feed'])
  t.deepEqual(s.errors, [])
  // Nothing is left marked as still updating.
  t.deepEqual(s.updating, {})
})

test('OPML import: an importance tag applies to its own outline only', t => {
  let attrs = o => Object.fromEntries(Object.entries(o).map(([k, value]) => [k, {value}]))
  let nodes = [
    {attributes: attrs({xmlUrl: 'https://a.example/feed', category: 'importance/30,news'})},
    {attributes: attrs({xmlUrl: 'https://b.example/feed', category: 'news'})}
  ]
  let s = make(), follows = {}
  s.xpath = () => []
  s.importList(null, nodes, [], 0, follows)
  t.deepEqual(Object.values(follows).map(f => [f.url, f.importance, f.tags]), [
    ['https://a.example/feed', 30, ['news']],
    ['https://b.example/feed', 0, ['news']]
  ])
})

test('HTML export lists follows alphabetically', async t => {
  // The export builds its markup with the page's DOM.
  globalThis.document = parseHTML('<html><body></body></html>').document
  t.teardown(() => { delete globalThis.document })
  let s = make()
  for (let title of ['banana', 'cherry', 'apple'])
    s.all[title] = {id: title, title, url: `https://${title}.example/`, importance: 0}
  await s.exportTo({format: 'html'}, 1)
  let contents = s.updates.at(-1).contents
  t.true(contents.indexOf('apple') < contents.indexOf('banana'))
  t.true(contents.indexOf('banana') < contents.indexOf('cherry'))
})

test('choosing a theme sets it, and choosing it again clears it', async t => {
  let s = make()
  await s.changeSetting({name: 'mode-theme', value: 'dark'})
  t.is(s.settings['mode-theme'], 'dark')
  await s.changeSetting({name: 'mode-theme', value: 'light'})
  t.is(s.settings['mode-theme'], 'light')
  await s.changeSetting({name: 'mode-theme', value: 'light'})
  t.is(s.settings['mode-theme'], null)
})

test('an import file that is not valid reports an error', async t => {
  let s = make()
  await s.importFrom({format: 'json', contents: '<opml></opml>'}, 1)
  t.is(s.updates.at(-1).op, 'error')
  t.regex(s.updates.at(-1).message, /import failed/)

  // An OPML file with no outlines is not silently ignored either.
  s.dom = str => parseHTML(str).document
  s.xpath = () => []
  s.updates = []
  await s.importFrom({format: 'opml', contents: '<opml><body></body></opml>'}, 1)
  t.is(s.updates.at(-1).op, 'error')
  t.deepEqual(s.all, {})
})

test('a readable import file is acknowledged and applied', async t => {
  let s = make()
  await s.importFrom({format: 'json', contents: '{"settings": {"mode-theme": "dark"}}'}, 1)
  t.is(s.updates.find(u => u.op === 'imported').op, 'imported')
  t.is(s.settings['mode-theme'], 'dark')
})

test('a feed file keeps its newest posts and bodies, and does not re-add what it trimmed', async t => {
  let all = []
  for (let n = 1; n <= 2100; n++)
    all.push(post(n, `Post ${n}`, {html: `<p>body ${n}</p>`}))
  let feeds = {'https://blog.example/feed': {title: 'Blog', posts: all}}
  let s = make(feeds)
  let follow = {url: 'https://blog.example/feed'}
  await s.refresh(follow, 0)
  let path = `/feeds/${follow.id}.json`
  // Everything the feed lists is kept, however much that is.
  t.is(s.files.get(path).posts.length, 2100)

  // Once the feed lists only the newest posts, the oldest are trimmed.
  feeds['https://blog.example/feed'].posts = all.slice(-5)
  await s.refresh(follow, 0)
  let meta = s.files.get(path)
  t.is(meta.posts.length, 2000)
  t.is(Object.keys(meta.details).length, 500)
  t.is(meta.posts[0].title, 'Post 2100')
  t.truthy(meta.details[meta.posts[0].id])
  t.false(meta.posts.some(p => p.title === 'Post 1'))
  t.true(meta.posts.some(p => p.title === 'Post 101'))

  // A trimmed post that the feed lists again is a post like any other: it
  // keeps its date and does not become the follow's latest.
  feeds['https://blog.example/feed'].posts = all
  await s.refresh(follow, 0)
  meta = s.files.get(path)
  t.is(meta.posts.length, 2100)
  t.is(meta.posts[0].title, 'Post 2100')
  t.is(meta.posts.find(p => p.title === 'Post 1').updatedAt.getTime(), all[0].publishedAt.getTime())
})

test('loading posts sends the bodies of the requested range only', async t => {
  let posts = []
  for (let n = 1; n <= 50; n++)
    posts.push(post(n, `Post ${n}`, {html: `<p>body ${n}</p>`}))
  let s = make({'https://blog.example/feed': {title: 'Blog', posts}})
  let follow = {url: 'https://blog.example/feed'}
  await s.refresh(follow, 0)

  // Newest first: the second page of 20 starts at Post 30.
  await s.loadPosts({id: follow.id, from: 20, to: 40}, 1)
  let meta = s.updates.findLast(u => u.op === 'load').meta
  t.is(meta.posts.length, 50)
  t.is(Object.keys(meta.details).length, 20)
  t.is(meta.details[meta.posts[20].id].title, 'Post 30')
  t.is(meta.details[meta.posts[0].id], undefined)
})

test('scrape: new, edited, backdated and no longer listed posts', async t => {
  let url = 'https://blog.example/feed'
  let feeds = {[url]: {title: 'Blog', posts: [
    post(1, 'One', {html: '<p>one</p>'}), post(2, 'Two', {html: '<p>two</p>'}),
    post(3, 'Three', {html: '<p>three</p>'})]}}
  let s = make(feeds)
  let meta = {url, feed: url, posts: [], details: {}}
  let titles = () => Object.fromEntries(meta.posts.map(p => [p.url.slice(-1), p.title]))
  let at = n => post(n).publishedAt.getTime()
  let by = n => meta.posts.find(p => p.url.endsWith(`/${n}`))

  await s.scrape(meta, 0)
  t.deepEqual(titles(), {1: 'One', 2: 'Two', 3: 'Three'})
  t.is(meta.posts[0].title, 'Three')

  // Post 2 is renamed with the same date, post 1 comes back with a later date
  // (an edit: it keeps its date and gains an update time), post 3 comes back
  // with an earlier date (it is backdated and otherwise left alone), and a
  // fourth is new.
  feeds[url].posts = [
    post(1, 'One, edited', {publishedAt: post(10).publishedAt, html: '<p>one!</p>'}),
    post(2, 'Two, renamed', {html: '<p>two!</p>'}),
    post(3, 'Three, again', {publishedAt: post(0).publishedAt, html: '<p>three!</p>'}),
    post(4, 'Four', {html: '<p>four</p>'})]
  await s.scrape(meta, 0)
  t.deepEqual(titles(), {1: 'One, edited', 2: 'Two, renamed', 3: 'Three', 4: 'Four'})
  t.is(by(1).publishedAt.getTime(), at(1))
  t.is(by(1).updatedAt.getTime(), at(10))
  t.is(by(2).publishedAt.getTime(), at(2))
  t.is(by(3).publishedAt.getTime(), at(0))
  t.is(meta.details[by(2).id].html, 'two!')
  t.is(meta.details[by(3).id].html, 'three')

  // A local post that is newer than the oldest one in the feed, but which the
  // feed does not list, has been removed - one older than that is kept.
  meta.posts.push({id: 'gone', url: 'https://blog.example/9', title: 'Gone',
    publishedAt: post(9).publishedAt, updatedAt: post(9).publishedAt})
  meta.posts.push({id: 'old', url: 'https://blog.example/8', title: 'Old',
    publishedAt: post(-5).publishedAt, updatedAt: post(-5).publishedAt})
  await s.scrape(meta, 0)
  t.false(meta.posts.some(p => p.id === 'gone'))
  t.true(meta.posts.some(p => p.id === 'old'))

  // When every post has the same title, they are listed by their text.
  feeds[url].posts = [post(1, 'Status', {text: 'first'}), post(2, 'Status', {text: 'second'})]
  await s.scrape(meta, 0)
  t.is(by(1).title, 'first')
  t.is(by(2).title, 'second')
})
