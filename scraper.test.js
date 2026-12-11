//
// scraper.test.js
//
// Unit tests for the vendored scraping engine (src/js/fraidyscrape). These run
// in plain Node - the engine is CommonJS and its JSON/text paths need no DOM,
// so we can exercise rule detection, request building and the JSON scrape
// pipeline directly. (The HTML/XML paths need a browser DOMParser + xpath and
// are covered by the app at runtime rather than here.)
//
const test = require('ava').default
const fs = require('fs')
const F = require('./src/js/fraidyscrape')
const defs = require('./defs/social.json')

// A scraper over the real shipped rules. parser/xpath are only touched by the
// HTML/XML paths, so JSON-only tests can leave them null.
const social = () => new F(defs, null, null)

// Drain a detect() queue into the concrete requests it would fire.
function requestsFor(scraper, url) {
  let tasks = scraper.detect(url), reqs = [], req
  while ((req = scraper.nextRequest(tasks)))
    reqs.push({ id: req.id, url: req.url })
  return reqs
}

//
// detect() - match a URL against the ruleset, capture arguments, build a queue.
//
test('detect: known platform URL selects its rule', t => {
  let tasks = social().detect('https://www.reddit.com/r/programming')
  t.is(tasks.queue[tasks.queue.length - 1], 'reddit.com:sub')
  t.is(tasks.vars.url, 'https://www.reddit.com/r/programming')
})

test('detect: unknown URL falls back to the default rule', t => {
  let tasks = social().detect('https://some-random-blog.example/posts')
  t.deepEqual(tasks.queue, ['default'])
  t.is(tasks.vars.url, 'https://some-random-blog.example/posts')
})

//
// nextRequest()/setupRequest() - build the concrete request URL. This is what
// exercises the native-URL request builder that replaced the `url` polyfill:
// captured arguments are interpolated and the rule's querystring is preserved.
//
test('nextRequest: interpolates captured args into the feed URL', t => {
  let reqs = requestsFor(social(), 'https://www.youtube.com/channel/UC123')
  t.is(reqs.length, 1)
  t.is(reqs[0].id, 'youtube.com:channel')
  t.is(reqs[0].url, 'https://www.youtube.com/feeds/videos.xml?channel_id=UC123')
})

test('nextRequest: preserves an existing querystring on the rule URL', t => {
  let reqs = requestsFor(social(), 'https://www.reddit.com/r/programming')
  t.is(reqs[0].url, 'https://www.reddit.com/r/programming/top/.rss?sort=top')
})

test('nextRequest: expands a multi-step queue (token then data)', t => {
  let reqs = requestsFor(social(), 'https://twitter.com/jack')
  t.deepEqual(reqs.map(r => r.id),
    ['twitter.com:token', 'twitter.com:user', 'twitter.com:timeline'])
  // The JSON-in-querystring survives URL rebuilding, with the captured
  // username interpolated and the quotes percent-encoded.
  t.true(reqs[1].url.includes('variables={%22screen_name%22:%22jack%22'))
})

test('nextRequest: Instagram fetches the profile page for a CSRF token, then posts the GraphQL query', t => {
  let scraper = social()
  let tasks = scraper.detect('https://www.instagram.com/gloomstomper?stkn=djJqb2ZreXhlZWtz')
  t.deepEqual(tasks.queue, ['instagram.com:csrf', 'instagram.com:user'])

  // Step one: the profile page, with the browser's login cookies. The share
  // token on the pasted URL is not part of the username.
  let page = scraper.nextRequest(tasks)
  t.is(page.url, 'https://www.instagram.com/gloomstomper/')
  t.is(page.options.credentials, 'include')
  t.is(page.options.headers['X-IG-App-Id'], '936619743392459')

  // Step two: the token scraped from the page goes out as a header on the
  // timeline query, whose form body carries the username.
  tasks.vars.csrf = 'tok123'
  let query = scraper.nextRequest(tasks)
  t.is(query.url, 'https://www.instagram.com/graphql/query')
  t.is(query.options.method, 'POST')
  t.is(query.options.credentials, 'include')
  t.is(query.options.headers['X-CSRFToken'], 'tok123')
  t.is(query.options.headers['Content-Type'], 'application/x-www-form-urlencoded')
  t.true(query.options.body.startsWith('doc_id='))
  t.true(query.options.body.includes('%22username%22%3A%22gloomstomper%22'))
})

test('scrape: Instagram timeline query becomes posts with the profile as the follow', async t => {
  let scraper = social()
  let tasks = { queue: [], vars: { url: 'https://www.instagram.com/gloomstomper', username: 'gloomstomper' } }
  let body = JSON.parse(fs.readFileSync('test/instagram-posts.json'))
  let res = jsonResponse('https://www.instagram.com/graphql/query', body)
  let out = (await scraper.scrape(tasks, { id: 'instagram.com:user' }, res)).out

  t.is(out.title, 'gloomstomper')
  t.is(out.author, 'gloomstomper')
  t.true(out.photos.avatar.startsWith('https://scontent-lax3-2.cdninstagram.com/'))
  t.is(out.posts.length, 2)
  t.is(out.posts[0].url, 'https://www.instagram.com/p/DXeUNTYiAIR/')
  t.is(out.posts[0].text, 'out of mana')
  t.deepEqual(out.posts[0].publishedAt, new Date(1776946312 * 1000))
  t.true(out.posts[0].graphic.full.startsWith('https://'))
  t.true(out.posts[0].video.full.startsWith('https://'))
})

test('scrape: Instagram carousel posts carry every slide, not just the cover image', async t => {
  let scraper = social()
  let tasks = { queue: [], vars: { url: 'https://www.instagram.com/iamfieldnotes', username: 'iamfieldnotes' } }
  let body = JSON.parse(fs.readFileSync('test/instagram-carousel.json'))
  let res = jsonResponse('https://www.instagram.com/graphql/query', body)
  let out = (await scraper.scrape(tasks, { id: 'instagram.com:user' }, res)).out

  t.is(out.posts.length, 2)
  let carousel = out.posts[0], single = out.posts[1]
  t.is(carousel.url, 'https://www.instagram.com/p/DeK7cOzk8A2/')
  t.is(carousel.text, 'Anyone T9 anymore?')
  // The cover image is the post's own graphic; the other 13 slides are embeds.
  t.true(carousel.graphic.full.startsWith('https://scontent-'))
  t.falsy(carousel.video?.full)
  t.is(carousel.embeds.length, 13)
  let urls = [carousel.graphic.full, ...carousel.embeds.map(e => e.graphic.full)]
  t.is(new Set(urls).size, 14)
  t.true(carousel.embeds.every(e => !e.video?.full && !e.text))

  // A plain video post is unchanged and gets no embeds.
  t.is(single.url, 'https://www.instagram.com/p/DeDPAyET1lW/')
  t.true(single.video.full.startsWith('https://'))
  t.is((single.embeds || []).length, 0)
})

//
// scrape() - full JSON pipeline: jsonpath extraction, nested rule recursion,
// and the assign transforms (html-to-text, url, date). The `url` transform is
// the other native-URL replacement, so relative post links must resolve
// against the feed's base URL.
//
function jsonResponse(url, body) {
  return {
    status: 200, ok: true, url,
    headers: new Map([['content-type', 'application/json']]),
    text: async () => JSON.stringify(body)
  }
}

const JSON_FEED = {
  version: 'https://jsonfeed.org/version/1',
  title: 'Example &amp; Co Blog',
  home_page_url: 'https://blog.example.com/',
  description: 'A test feed',
  icon: 'https://blog.example.com/avatar.png',
  items: [
    { id: '1', url: '/2020/01/hello', title: 'Hello &amp; welcome',
      content_html: '<p>Hi</p>', date_published: '2020-01-02T10:00:00Z' },
    { id: '2', url: 'https://blog.example.com/2020/02/second', title: 'Second post',
      content_html: '<p>More</p>', date_published: '2020-02-03T12:00:00Z' }
  ]
}

test('scrape: extracts a JSON Feed into normalized posts', async t => {
  let scraper = social()
  let tasks = { queue: [], vars: { url: 'https://blog.example.com/' } }
  let res = jsonResponse('https://blog.example.com/feed.json', JSON_FEED)
  let out = (await scraper.scrape(tasks, { id: 'jsonfeed' }, res)).out

  // html-to-text decodes entities in the feed title.
  t.is(out.title, 'Example & Co Blog')
  t.is(out.photos.avatar, 'https://blog.example.com/avatar.png')
  t.is(out.posts.length, 2)

  // The `url` transform resolves a relative post link against the base URL...
  t.is(out.posts[0].url, 'https://blog.example.com/2020/01/hello')
  t.is(out.posts[0].title, 'Hello & welcome')
  t.true(out.posts[0].publishedAt instanceof Date)

  // ...and leaves an already-absolute link untouched.
  t.is(out.posts[1].url, 'https://blog.example.com/2020/02/second')
})

test('scrape: a post date that cannot be read is left unset', async t => {
  let scraper = social()
  let tasks = { queue: [], vars: { url: 'https://blog.example.com/' } }
  let feed = structuredClone(JSON_FEED)
  feed.items[0].date_published = 'not a date'
  let res = jsonResponse('https://blog.example.com/feed.json', feed)
  let out = (await scraper.scrape(tasks, { id: 'jsonfeed' }, res)).out
  t.is(out.posts.length, 2)
  t.falsy(out.posts[0].publishedAt)
  t.true(out.posts[1].publishedAt instanceof Date)
})

//
// A rule-independent unit for the transform pipeline - pins the behavior of the
// native-URL `url` transform alongside the other mods, without depending on the
// shipped ruleset.
//
test('scrape: assign transforms (url, int, slug) applied to values', async t => {
  let scraper = new F({
    widget: {
      acceptJson: [
        { var: 'out:link', op: '$.path', mod: ['url'] },
        { var: 'out:count', op: '$.count', mod: ['int'] },
        { var: 'out:slugged', op: '$.tag', mod: ['slug'] }
      ]
    }
  }, null, null)
  let tasks = { queue: [], vars: { url: 'https://host.example/base/' } }
  let res = jsonResponse('https://host.example/x.json',
    { path: '/x/y', count: '42', tag: 'hello world' })
  let out = (await scraper.scrape(tasks, { id: 'widget' }, res)).out

  t.is(out.link, 'https://host.example/x/y')   // resolved via native URL
  t.is(out.count, 42)                          // coerced to Number
  t.is(out.slugged, '#hello%20world')          // slug encodes the value
})

//
// Regression tests for the rule engine.
//
test('scrape: Tumblr posts and avatar sizes', async t => {
  let scraper = social()
  let tasks = scraper.detect('https://staff.tumblr.com')
  let req = scraper.nextRequest(tasks)
  let res = jsonResponse(req.url, {response: {
    blog: {title: 'Staff', name: 'staff', url: 'https://staff.tumblr.com/',
      avatar: [{width: 64, height: 64, url: 'https://a.example/64.png'},
        {width: 128, height: 128, url: 'https://a.example/128.png'}]},
    posts: [
      {id_string: '1', blog_name: 'staff', summary: 'Own post', timestamp: 1600000000,
        content: [{type: 'text', text: 'hello'}, {type: 'text', text: 'world'}]},
      {id_string: '2', blog_name: 'staff', summary: 'Reblog', timestamp: 1600000100,
        content: [], trail: [{post: {id: '9'}, blog: {name: 'other'},
          content: [{type: 'text', text: 'from the trail'}]}]}
    ]}})
  let out = (await scraper.scrape(tasks, req, res)).out

  // `${width}x${height}` is two variables, not one greedy match.
  t.deepEqual(out.photos, {'64x64': 'https://a.example/64.png'})
  t.is(out.posts.length, 2)
  t.is(out.posts[0].html, '<p>hello</p><p>world</p>')
  // A reblog's content lives in its trail.
  t.is(out.posts[1].html, '<p>from the trail</p>')
  t.is(out.posts[1].url, 'https://other.tumblr.com/post/9')
})

test('scrape: a failed `match` leaves the variable unset', async t => {
  let scraper = new F({
    widget: {
      acceptJson: [
        { var: 'out:missing', op: '$.nothing', match: 'v=(\\d+)' },
        { var: 'out:unmatched', op: '$.u', match: 'v=(\\d+)' },
        { var: 'out:matched', op: '$.v', match: 'v=(\\d+)' }
      ]
    }
  }, null, null)
  let tasks = { queue: [], vars: { url: 'https://host.example/' } }
  let res = jsonResponse('https://host.example/x.json',
    { u: 'https://y.example/?q=1', v: 'https://y.example/?v=42' })
  let out = (await scraper.scrape(tasks, { id: 'widget' }, res)).out
  t.deepEqual(out, { matched: '42' })
})

test('scrape: op chains stop at a number; s/// leaves "$" in the text alone', async t => {
  let scraper = new F({
    widget: {
      acceptJson: [
        { var: 'out:n', op: ['$.a', '$.b'] },
        { var: 'tags:cats', op: '=CAT' },
        { var: 'out:text', op: '$.text', mod: ['s/#(\\w+)/[$tags:$1]/g'] },
        { var: 'out:enc', op: '$.uri', mod: ['encode'] }
      ]
    }
  }, null, null)
  let tasks = { queue: [], vars: { url: 'https://host.example/' } }
  let res = jsonResponse('https://host.example/x.json',
    { a: 5, b: 7, text: 'costs $20 and $HOME #cats', uri: 'https://x.example/t?a=b&c=d' })
  let out = (await scraper.scrape(tasks, { id: 'widget' }, res)).out
  t.is(out.n, 5)
  t.is(out.text, 'costs $20 and $HOME [CAT]')
  t.is(out.enc, 'https%3A%2F%2Fx.example%2Ft%3Fa%3Db%26c%3Dd')
})
