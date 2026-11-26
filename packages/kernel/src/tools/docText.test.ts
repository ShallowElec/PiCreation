import { describe, expect, it } from 'vitest'
import { htmlToText } from './docText'

const page = `<!doctype html><html><head><title>Images API &mdash; Docs</title>
<style>body { color: red }</style><script>const p = "<p>not text</p>"</script></head>
<body><nav><a href="/">Home</a><ul><li>Guides</li></ul></nav>
<h1>Create  an image</h1>
<p>Send a <code>POST</code> to <a href="/v1/images">the endpoint</a>, as <a href="#auth">above</a>.<a href="/x"><svg><path/></svg></a></p>
<pre><code class="json"><span>{</span>
  "prompt": "a &lt;cat&gt;",
  "n": 1
}</code></pre>
<h2>Prices</h2>
<table><tr><th>Model</th><th>Price</th></tr><tr><td>pix-1</td><td>$0.04&nbsp;/ image</td></tr></table>
<ul><li>One &amp; two</li><li>Three &#x2192; four</li></ul><!-- a comment --></body></html>`

describe('htmlToText', () => {
  it('keeps the headings, text, links, code, tables and lists of a docs page, and nothing of its scripts, styles or navigation', () => {
    expect(htmlToText(page, 'https://docs.example.com/api/')).toBe(
      [
        'Images API — Docs',
        '',
        '# Create an image',
        '',
        'Send a `POST` to [the endpoint](https://docs.example.com/v1/images), as above.',
        '',
        '```',
        '{',
        '  "prompt": "a <cat>",',
        '  "n": 1',
        '}',
        '```',
        '',
        '## Prices',
        '',
        'Model | Price',
        'pix-1 | $0.04 / image',
        '',
        '- One & two',
        '- Three → four',
      ].join('\n'),
    )
  })

  it.each([
    ['a script left open', '<p>Text</p><script>let a = "<b>x</b>"', 'Text'],
    ['a code block left open', '<p>Text</p><pre>  a\n  b', 'Text\n\n```\n  a\n  b\n```'],
    ['a link of an image only', '<p>Text<a href="/x"><img src="x.png"></a></p>', 'Text'],
    ['an address no browser follows', '<p><a href="javascript:void(0)">Text</a></p>', 'Text'],
  ])('reads %s without leaking markup or code', (_, html, text) => {
    expect(htmlToText(html, 'https://docs.example.com/')).toBe(text)
  })
})
