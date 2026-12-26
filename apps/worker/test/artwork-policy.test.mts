import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { type AddressInfo, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { assertSafeSvg } from '../dist/artwork/svg-policy.js';

const child = fileURLToPath(new URL('../dist/artwork/child.js', import.meta.url));
const fixture = (name: string) => readFile(new URL(`./fixtures/artwork/${name}`, import.meta.url));
type Inspection = { mimeType: string; width: number; height: number; originalSha256: string; preview: Buffer };

async function inspect(bytes: Buffer): Promise<Inspection> {
  const run = spawn(process.execPath, [child], { stdio: ['pipe', 'pipe', 'pipe'] });
  const stdout: Buffer[] = [];
  run.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
  run.stdin.end(bytes);
  const code = await new Promise<number | null>((resolve) => run.on('close', resolve));
  if (code !== 0) throw Object.assign(new Error(`inspection exited ${code}`), { exitCode: code });
  const result = JSON.parse(Buffer.concat(stdout).toString()) as Omit<Inspection, 'preview'> & { preview: string };
  return { ...result, preview: Buffer.from(result.preview, 'base64') };
}
const rejected = (bytes: Buffer, label: string) =>
  assert.rejects(inspect(bytes), { exitCode: 65 }, `${label} must be rejected by policy`);
const tooLarge = (bytes: Buffer, label: string) =>
  assert.rejects(inspect(bytes), { exitCode: 66 }, `${label} must be rejected for its pixel size`);
const svg = (body: string, attributes = '') =>
  Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="40" height="20"${attributes}>${body}</svg>`,
  );

test('representative Illustrator, Inkscape and Figma exports are accepted byte-for-byte', async () => {
  for (const name of ['illustrator.svg', 'inkscape.svg', 'figma.svg']) {
    const bytes = await fixture(name);
    const result = await inspect(bytes);
    assert.equal(result.mimeType, 'image/svg+xml', name);
    assert.equal(result.originalSha256, createHash('sha256').update(bytes).digest('hex'), name);
  }
});

test('ordinary SVG authoring constructs are accepted', async () => {
  const cases = [
    svg(
      '<rect width="40" height="20"/>',
      ' version="1.1" baseProfile="full" class="logo" data-name="x" xml:space="preserve"',
    ),
    svg('<title>Fish &amp; Chips &#169; &#x2122;</title><rect width="40" height="20"/>'),
    svg('<text x="2" y="15" font-family="sans-serif" font-size="12">Hi <tspan font-weight="bold">there</tspan></text>'),
    svg(
      '<defs><pattern id="p" width="4" height="4" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1"/></pattern></defs><rect width="40" height="20" fill="url(#p)"/>',
    ),
    svg(
      '<style><![CDATA[ .a { fill: rgb(10, 20, 30) } #b, rect.c > circle { stroke: hsl(0, 50%, 50%) } ]]></style><rect class="a" width="4" height="4"/>',
    ),
    svg('<g aria-hidden="true" role="img" focusable="false"><path d="M0 0h4v4z" fill="currentColor"/></g>'),
  ];
  for (const bytes of cases) assert.equal((await inspect(bytes)).mimeType, 'image/svg+xml', bytes.toString());
});

test('large representative exports fit the retuned element and expansion budgets', async () => {
  const shapes = Array.from({ length: 10_000 }, (_, i) => `<rect x="${i % 40}" y="${i % 20}" width="1" height="1"/>`);
  const result = await inspect(svg(`<g>${shapes.join('')}</g>`));
  assert.equal(result.mimeType, 'image/svg+xml');
  await rejected(svg(Array.from({ length: 20_001 }, () => '<g/>').join('')), 'unbounded element count');
});

test('what the SVG policy keeps is bounded for classes, attributes and stylesheet references', () => {
  const styled = (rules: string, body = '<g id="a"/>') => svg(`<style>${rules}</style>${body}`);
  const selectors = (count: number) => Array.from({ length: count }, (_, i) => `.s${i}`).join(',');
  const refused = (bytes: Buffer, reason: RegExp) => assert.throws(() => assertSafeSvg(bytes), reason);
  refused(svg(`<g class="${'ab '.repeat(100_001)}"/>`), /SVG resource limit/);
  refused(svg(`<g class="${'ab '.repeat(60_000)}"/>`.repeat(2)), /SVG resource limit/);
  refused(styled(`${selectors(300)}{fill:${'url(#a) '.repeat(100)}}`), /SVG reference limit/);
  refused(
    styled('b{fill:url(#a)}'.repeat(15_000) + '</style><style>' + 'b{fill:url(#a)}'.repeat(15_000)),
    /SVG reference/,
  );
  // The attributes never reach a complete tag, so only a count during parsing can refuse them.
  refused(svg(`<g ${Array.from({ length: 65 }, (_, i) => `data-a${i}=""`).join(' ')} <`), /SVG resource limit/);

  const shapes = '<path class=" st0  layer selected " d="M0 0h4v4z"/>'.repeat(19_000);
  assert.doesNotThrow(() => assertSafeSvg(styled(`${selectors(5_000)}{fill:url(#a)}`, `<g id="a"/>${shapes}`)));
});

test('filter use is bounded per element so heavy filter graphs cannot hold a worker', async () => {
  const filter = '<defs><filter id="f"><feGaussianBlur stdDeviation="2"/></filter></defs>';
  const filtered = (count: number) =>
    svg(`${filter}${Array.from({ length: count }, () => '<rect width="40" height="20" filter="url(#f)"/>').join('')}`);
  assert.equal((await inspect(filtered(10))).mimeType, 'image/svg+xml');
  await rejected(filtered(1_001), 'excessive filtered elements');
  await rejected(
    svg(`${filter}<rect id="r" width="40" height="20" filter="url(#f)"/>${'<use href="#r"/>'.repeat(1_000)}`),
    'filtered element repeated through use',
  );
});

test('embedded PNG/JPEG rasters are allowed only inside the decoded pixel budget', async () => {
  const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'red' } })
    .png()
    .toBuffer();
  const jpeg = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'blue' } })
    .jpeg()
    .toBuffer();
  const image = (mime: string, bytes: Buffer) =>
    svg(`<image width="20" height="20" xlink:href="data:${mime};base64,${bytes.toString('base64')}"/>`);
  assert.equal((await inspect(image('image/png', png))).mimeType, 'image/svg+xml');
  assert.equal((await inspect(image('image/jpeg', jpeg))).mimeType, 'image/svg+xml');
  const huge = Buffer.from(png);
  huge.writeUInt32BE(10_000, 16);
  huge.writeUInt32BE(10_000, 20);
  await rejected(image('image/png', huge), 'embedded raster over the pixel budget');
  await rejected(image('image/png', jpeg), 'embedded raster with mismatched type');
  await rejected(image('image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), 'embedded SVG');
  await rejected(image('text/html', Buffer.from('<script>alert(1)</script>')), 'embedded non-image data');
});

test('a valid image over the pixel limit is rejected for its size, not as an unsupported file (#445)', async () => {
  const huge = await sharp({ create: { width: 8000, height: 8000, channels: 3, background: 'white' } })
    .png()
    .toBuffer();
  await tooLarge(huge, '8000x8000 PNG');
  const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'red' } })
    .png()
    .toBuffer();
  const wide = Buffer.from(png);
  wide.writeUInt32BE(12_001, 16);
  wide.writeUInt32BE(1, 20);
  await tooLarge(wide, '12001x1 PNG header');
  await tooLarge(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="12001" height="2"/>'), '12001px SVG');
});

test('other policy failures keep the generic rejection', async () => {
  await rejected(Buffer.from('not an image'), 'unrecognized bytes');
  const small = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'red' } })
    .png()
    .toBuffer();
  await rejected(small.subarray(0, small.length - 5), 'truncated PNG');
});

const SVG_11 = 'svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"';
const SVG_10 = 'svg PUBLIC "-//W3C//DTD SVG 1.0//EN" "http://www.w3.org/TR/2001/REC-SVG-20010904/DTD/svg10.dtd"';
const root = svg('<rect width="40" height="20" fill="red"/>').toString();

test('the standard DOCTYPE line of a drawing program is accepted and the original kept (#1304)', async () => {
  const corel = await fixture('coreldraw-style.svg');
  const result = await inspect(corel);
  assert.equal(result.mimeType, 'image/svg+xml');
  assert.equal(result.originalSha256, createHash('sha256').update(corel).digest('hex'));
  assert.equal((await sharp(result.preview).metadata()).format, 'png');
  const without = Buffer.from(corel.toString().replace(/<!DOCTYPE[^>]*>/, ''));
  assert.notEqual(without.length, corel.length);
  assert.deepEqual((await inspect(without)).preview, result.preview);

  for (const [label, text] of [
    ['SVG 1.1', `<!DOCTYPE ${SVG_11}>${root}`],
    ['SVG 1.0', `<!DOCTYPE ${SVG_10}>${root}`],
    ['SVG 1.0 by its date', `<!DOCTYPE ${SVG_10.replace('SVG 1.0', 'SVG 20010904')}>${root}`],
    ['SVG 1.1 Tiny', `<!DOCTYPE ${SVG_11.replace('1.1//', '1.1 Tiny//').replace('svg11.', 'svg11-tiny.')}>${root}`],
    ['name only', `<!DOCTYPE svg>${root}`],
    ['line breaks, tabs and spaces', `<!DOCTYPE\r\n\t${SVG_11.replaceAll(' "', '\r\n  "')} \n>${root}`],
    ['single quotes', `<!DOCTYPE ${SVG_11.replaceAll('"', "'")}>${root}`],
    ['comments around the line', `<!-- a [ --><!DOCTYPE ${SVG_11}><!-- <!DOCTYPE x [ ]> -->${root}`],
    ['UTF-8 BOM', `\uFEFF<!DOCTYPE ${SVG_11}>${root}`],
  ] as const) {
    const bytes = Buffer.from(text);
    assert.doesNotThrow(() => assertSafeSvg(bytes), label);
    assert.equal((await sharp(bytes).metadata()).format, 'svg', label);
  }
});

test('any other DOCTYPE stays rejected (#1304)', async () => {
  const line = `<!DOCTYPE ${SVG_11}>`;
  const entity = '<!ENTITY x "y">';
  const cases: Array<[string, string | Buffer]> = [
    ['internal part', `<!DOCTYPE ${SVG_11} [${entity}]>${root}`],
    ['empty internal part', `<!DOCTYPE ${SVG_11} []>${root}`],
    ['internal part without spaces', `<!DOCTYPE svg[${entity}]>${root}`],
    ['internal part after line breaks', `<!DOCTYPE ${SVG_11}\r\n\t [\n${entity}\n]\n>${root}`],
    ['internal part after single quotes', `<!DOCTYPE ${SVG_11.replaceAll('"', "'")} [${entity}]>${root}`],
    ['internal part never closed', `<!DOCTYPE svg [${root}`],
    ['parameter entity', `<!DOCTYPE svg [<!ENTITY % p SYSTEM "http://www.w3.org/p.dtd"> %p;]>${root}`],
    ['default attribute', `<!DOCTYPE svg [<!ATTLIST rect onload CDATA "alert(1)">]>${root}`],
    ['bracket inside the public name', `<!DOCTYPE ${SVG_11.replace('SVG 1.1', 'SVG [1.1]')}>${root}`],
    ['bracket inside the address', `<!DOCTYPE ${SVG_11.replace('svg11.dtd', '[svg11.dtd')}>${root}`],
    ['> inside the address, then an internal part', `<!DOCTYPE svg SYSTEM "a>" [${entity}]>${root}`],
    ['mismatched quotes', `<!DOCTYPE ${SVG_11.replace('EN"', "EN'")}>${root}`],
    ['unclosed quote', `<!DOCTYPE ${SVG_11.slice(0, -1)}>${root}`],
    ['lower-case keyword', `<!doctype svg>${root}`],
    ['mixed-case keyword', `<!DocType svg [${entity}]>${root}`],
    ['lower-case PUBLIC', `<!DOCTYPE ${SVG_11.replace('PUBLIC', 'public')}>${root}`],
    ['other root name', `<!DOCTYPE SVG>${root}`],
    ['HTML', `<!DOCTYPE html>${root}`],
    ['comment inside the line', `<!DOCTYPE svg <!-- c --> >${root}`],
    ['comment dashes inside the line', `<!DOCTYPE svg -- c -->${root}`],
    ['other address', `<!DOCTYPE ${SVG_11.replace('www.w3.org', 'example.com')}>${root}`],
    [
      'address that only starts like W3C',
      `<!DOCTYPE ${SVG_11.replace('www.w3.org', 'www.w3.org.example.com')}>${root}`,
    ],
    ['address with a sign-in part', `<!DOCTYPE ${SVG_11.replace('www.w3.org', 'www.w3.org@example.com')}>${root}`],
    ['address that climbs up', `<!DOCTYPE ${SVG_11.replace('Graphics', '..')}>${root}`],
    ['file address', `<!DOCTYPE svg SYSTEM "file:///etc/passwd">${root}`],
    ['relative address', `<!DOCTYPE svg SYSTEM "svg11.dtd">${root}`],
    ['public name without an address', `<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN">${root}`],
    ['text after the address', `<!DOCTYPE ${SVG_11} x>${root}`],
    ['second DOCTYPE', `${line}${line}${root}`],
    ['second DOCTYPE with an internal part', `${line}<!DOCTYPE svg [${entity}]>${root}`],
    ['DOCTYPE inside the root', svg(line)],
    ['DOCTYPE after the root', `${root}${line}`],
    ['DOCTYPE without a drawing', line],
    ['unclosed DOCTYPE', `<!DOCTYPE ${SVG_11}`],
    ['entity of the standard DTD', `${line}${svg('<title>&nbsp;</title>')}`],
    ['namespace only from the standard DTD', `${line}<svg width="4" height="4"><rect/></svg>`],
    ['null character in the line', `<!DOCTYPE svg\0>${root}`],
    ['null character before an internal part', `<!DOCTYPE svg \0[${entity}]>${root}`],
    ['non-breaking space in the line', `<!DOCTYPE\u00A0svg>${root}`],
    ['BOM inside the line', `<!DOCTYPE \uFEFFsvg>${root}`],
    ['very long address', `<!DOCTYPE ${SVG_11.replace('Graphics', 'a/'.repeat(1_000_000))}>${root}`],
    ['very long run of spaces, then an internal part', `<!DOCTYPE svg${' '.repeat(2_000_000)}[${entity}]>${root}`],
    ['UTF-16 LE', Buffer.from(`${line}${root}`, 'utf16le')],
    ['UTF-16 LE with BOM', Buffer.from(`\uFEFF${line}${root}`, 'utf16le')],
    ['UTF-16 BE with BOM', Buffer.from(`\uFEFF${line}${root}`, 'utf16le').swap16()],
  ];
  for (const [label, input] of cases)
    assert.throws(() => assertSafeSvg(Buffer.from(input as string)), Error, `${label} must be rejected`);
});

test('drawing an SVG never opens the address in its DOCTYPE (#1304)', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'insignia-dtd-'));
  let connections = 0;
  const server = createServer((socket) => {
    connections++;
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const dtd = join(directory, 'red.dtd');
    await writeFile(dtd, '<!ATTLIST rect fill CDATA "red">');
    const black = svg('<rect width="40" height="20"/>').toString();
    const expected = await sharp(Buffer.from(black)).raw().toBuffer();
    const internal = await sharp(Buffer.from(`<!DOCTYPE svg [<!ATTLIST rect fill CDATA "red">]>${black}`))
      .raw()
      .toBuffer();
    assert.notDeepEqual(internal, expected);
    for (const address of [`http://127.0.0.1:${port}/svg11.dtd`, pathToFileURL(dtd).href, dtd])
      for (const id of ['SYSTEM', 'PUBLIC "-//W3C//DTD SVG 1.1//EN"']) {
        const source = Buffer.from(`<!DOCTYPE svg ${id} "${address}">${black}`);
        assert.equal((await sharp(source).metadata()).format, 'svg');
        assert.deepEqual(await sharp(source, { density: 72 }).raw().toBuffer(), expected, `${id} ${address}`);
      }
    assert.equal(connections, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test('hostile SVG constructs remain rejected', async () => {
  const nested = Array.from(
    { length: 9 },
    (_, level) => `<g id="l${level + 1}">${Array.from({ length: 10 }, () => `<use href="#l${level}"/>`).join('')}</g>`,
  ).join('');
  const hostile: Array<[string, Buffer]> = [
    ['script', svg('<script>alert(1)</script>')],
    ['event handler', svg('<rect width="4" height="4" onload="alert(1)"/>')],
    ['event handler on root', svg('<rect width="4" height="4"/>', ' onload="alert(1)"')],
    ['external use', svg('<use href="https://example.com/a.svg#x"/>')],
    ['external image', svg('<image href="https://example.com/x.png" width="4" height="4"/>')],
    ['file image', svg('<image xlink:href="file:///etc/passwd" width="4" height="4"/>')],
    [
      'XXE entity',
      Buffer.from(
        '<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg"><title>&x;</title></svg>',
      ),
    ],
    ['undeclared entity', svg('<title>&x;</title>')],
    [
      'processing instruction',
      Buffer.from('<?xml-stylesheet href="https://example.com/a.css"?><svg xmlns="http://www.w3.org/2000/svg"/>'),
    ],
    ['@import', svg('<style>@import url(https://example.com/a.css);</style>')],
    ['@font-face', svg("<style>@font-face { font-family: x; src: url('https://example.com/x.woff') }</style>")],
    ['external CSS url', svg('<style>.a { fill: url(https://example.com/a) }</style><rect class="a"/>')],
    ['external style url', svg('<rect width="4" height="4" style="fill:url(https://example.com/a)"/>')],
    ['external attribute url', svg('<rect width="4" height="4" fill="url(https://example.com/a)"/>')],
    ['unterminated url', svg('<rect width="4" height="4" style="fill:url(https://example.com/a"/>')],
    ['CSS escape', svg('<rect width="4" height="4" style="fill:u\\72l(https://example.com/a)"/>')],
    ['CSS expression', svg('<rect width="4" height="4" style="width:expression(alert(1))"/>')],
    ['foreignObject', svg('<foreignObject width="4" height="4"/>')],
    ['XHTML script', svg('<h:script xmlns:h="http://www.w3.org/1999/xhtml">alert(1)</h:script>')],
    ['XInclude', svg('<xi:include xmlns:xi="http://www.w3.org/2001/XInclude" href="file:///etc/passwd"/>')],
    ['xml:base', svg('<use href="#a" xml:base="https://example.com/"/><rect id="a"/>')],
    ['animation', svg('<rect width="4" height="4"><animate attributeName="x" to="4"/></rect>')],
    ['set', svg('<a><set attributeName="href" to="javascript:alert(1)"/></a>')],
    ['feImage', svg('<filter id="f"><feImage href="https://example.com/x.png"/></filter>')],
    ['self reference', svg('<use href="#a" id="a"/>')],
    [
      'mutual reference',
      svg('<defs><g id="a"><use href="#b"/></g><g id="b"><use href="#a"/></g></defs><use href="#a"/>'),
    ],
    ['missing reference', svg('<rect width="4" height="4" fill="url(#missing)"/>')],
    ['billion laughs via use', svg(`<defs><rect id="l0" width="1" height="1"/>${nested}</defs><use href="#l9"/>`)],
    [
      'stylesheet recursion through a pattern',
      svg(
        '<style>.a{fill:url(#p)}</style><pattern id="p" width="2" height="2"><rect class="a" width="1" height="1"/></pattern><rect class="a"/>',
      ),
    ],
    ['missing namespace', Buffer.from('<svg width="4" height="4"><rect/></svg>')],
  ];
  for (const [label, bytes] of hostile) await rejected(bytes, label);
});

test('vector previews are rendered at preview scale rather than intrinsic size', async () => {
  const result = await inspect(await fixture('figma.svg'));
  assert.deepEqual([result.width, result.height], [24, 24]);
  const preview = await sharp(result.preview).metadata();
  assert.deepEqual([preview.width, preview.height], [512, 512]);
  const wide = await inspect(svg('<rect width="40" height="20" fill="red"/>'));
  const widePreview = await sharp(wide.preview).metadata();
  assert.deepEqual([widePreview.width, widePreview.height], [512, 256]);
});

async function phoneJpeg() {
  const primary = await sharp({ create: { width: 64, height: 32, channels: 3, background: 'red' } })
    .jpeg()
    .toBuffer();
  const secondary = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'blue' } })
    .jpeg()
    .toBuffer();
  const mpfPayload = Buffer.concat([Buffer.from('MPF\0', 'binary'), Buffer.from('MM\0*\0\0\0\x08', 'binary')]);
  const app2 = Buffer.alloc(4);
  app2.writeUInt16BE(0xffe2, 0);
  app2.writeUInt16BE(mpfPayload.length + 2, 2);
  return Buffer.concat([
    primary.subarray(0, 2),
    app2,
    mpfPayload,
    primary.subarray(2),
    secondary,
    Buffer.from('SEFHtrailer'),
  ]);
}

test('phone JPEGs with MPF images and trailers keep the original and inspect the primary image', async () => {
  const bytes = await phoneJpeg();
  const result = await inspect(bytes);
  assert.equal(result.mimeType, 'image/jpeg');
  assert.deepEqual([result.width, result.height], [64, 32]);
  assert.equal(result.originalSha256, createHash('sha256').update(bytes).digest('hex'));
  const truncated = await sharp({ create: { width: 64, height: 32, channels: 3, background: 'red' } })
    .jpeg()
    .toBuffer();
  await rejected(truncated.subarray(0, truncated.length - 20), 'JPEG without its primary EOI');
});

test('PNG bytes after IEND are inert and kept in the original', async () => {
  const png = await sharp({ create: { width: 8, height: 4, channels: 3, background: 'red' } })
    .png()
    .toBuffer();
  const bytes = Buffer.concat([png, Buffer.from('trailing editor data')]);
  const result = await inspect(bytes);
  assert.deepEqual([result.mimeType, result.width, result.height], ['image/png', 8, 4]);
  assert.equal(result.originalSha256, createHash('sha256').update(bytes).digest('hex'));
});

test('EXIF orientation is applied to the preview and the reported dimensions', async () => {
  const quadrant = (color: string) =>
    sharp({ create: { width: 32, height: 16, channels: 3, background: color } })
      .png()
      .toBuffer();
  const base = await sharp({ create: { width: 64, height: 32, channels: 3, background: 'white' } })
    .composite([
      { input: await quadrant('red'), left: 0, top: 0 },
      { input: await quadrant('lime'), left: 32, top: 0 },
      { input: await quadrant('blue'), left: 0, top: 16 },
    ])
    .png()
    .toBuffer();
  for (let orientation = 1; orientation <= 8; orientation++) {
    const source = await sharp(base).jpeg({ quality: 100 }).withMetadata({ orientation }).toBuffer();
    const result = await inspect(source);
    const turned = orientation >= 5;
    assert.deepEqual([result.width, result.height], turned ? [32, 64] : [64, 32], `orientation ${orientation}`);
    const expected = await sharp(source).rotate().raw().toBuffer({ resolveWithObject: true });
    const actual = await sharp(result.preview).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    assert.deepEqual([actual.info.width, actual.info.height], [expected.info.width, expected.info.height]);
    assert.ok(actual.data.equals(expected.data), `orientation ${orientation} preview pixels`);
  }
});
