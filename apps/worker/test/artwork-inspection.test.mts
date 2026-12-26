import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { type TestFn, test } from 'node:test';
import { inspectArtwork } from '../dist/artwork/inspection.js';
import { MAX_BYTES } from '../dist/artwork/limits.js';
import { runArtworkSandbox } from '../dist/artwork/sandbox.js';

let isolationUnavailable: string | undefined;
try {
  await runArtworkSandbox('isolation-probe.js', Buffer.from('{"mode":"probe"}'));
} catch {
  isolationUnavailable = 'NOT_RUN: qualified Linux bubblewrap/systemd user sandbox unavailable';
}
const isolatedTest = (name: string, fn: TestFn) => test(name, { skip: isolationUnavailable ?? false }, fn);
const svg = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="red"/></svg>',
);
isolatedTest('isolated inspector returns exact original identity and a raster preview', async () => {
  const result = await inspectArtwork(svg);
  assert.equal(result.originalSha256, createHash('sha256').update(svg).digest('hex'));
  assert.equal(result.mimeType, 'image/svg+xml');
  assert.equal(result.width, 40);
  assert.equal(result.height, 20);
  assert.deepEqual([...result.preview.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
});

isolatedTest('PNG and JPEG decode completely and preserve the source digest', async () => {
  const { default: sharp } = await import('sharp');
  for (const format of ['png', 'jpeg'] as const) {
    const source = await sharp({ create: { width: 32, height: 16, channels: 3, background: 'blue' } })
      [format]()
      .toBuffer();
    const result = await inspectArtwork(source);
    assert.equal(result.mimeType, `image/${format}`);
    assert.equal(result.originalSha256, createHash('sha256').update(source).digest('hex'));
    assert.equal((await sharp(result.preview).metadata()).width, 32);
    await assert.rejects(inspectArtwork(source.subarray(0, source.length - 5)));
  }
});
isolatedTest('unsupported magic, resource limits and hostile XML never become artwork', async () => {
  const cases = [
    Buffer.from('not an image'),
    Buffer.alloc(MAX_BYTES + 1),
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="12001" height="2"/>'),
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10000" height="10000"/>'),
  ];
  for (const body of [
    '<script>alert(1)</script>',
    '<image href="file:///etc/passwd"/>',
    '<image href="https://example.com/x.png"/>',
    '<foreignObject/>',
    '<g onclick="alert(1)"/>',
    '<use href="#a" id="a"/>',
    '<defs><g id="a"><use href="#b"/></g><g id="b"><use href="#a"/></g></defs><use href="#a"/>',
    '<rect fill="url(https://example.com/a)"/>',
    '<style>@import url(https://example.com/a.css);</style>',
  ])
    cases.push(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20">${body}</svg>`));
  cases.push(
    Buffer.from(
      '<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg">&x;</svg>',
    ),
  );
  cases.push(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><g></svg>'));
  for (const input of cases) await assert.rejects(inspectArtwork(input));
});
isolatedTest(
  'a valid image over the pixel limit is rejected with its own reason; other rejections have none (#445)',
  async () => {
    const { default: sharp } = await import('sharp');
    const huge = await sharp({ create: { width: 8000, height: 8000, channels: 3, background: 'white' } })
      .png()
      .toBuffer();
    await assert.rejects(inspectArtwork(huge), { code: 'REJECTED', reason: 'DIMENSIONS_TOO_LARGE' });
    await assert.rejects(inspectArtwork(Buffer.from('not an image')), (error: Record<string, unknown>) => {
      assert.equal(error.code, 'REJECTED');
      assert.equal(error.reason, undefined);
      return true;
    });
  },
);
isolatedTest('bounded local fragment reuse remains valid', async () => {
  const source = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><defs><rect id="box" width="10" height="10" fill="blue"/></defs><use href="#box" x="2"/></svg>',
  );
  assert.equal((await inspectArtwork(source)).mimeType, 'image/svg+xml');
});
isolatedTest('OS isolation really denies host files, network and code writes', async () => {
  const { runArtworkSandbox } = await import('../dist/artwork/sandbox.js');
  const { createServer } = await import('node:net');
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const directory = await mkdtemp('/tmp/insignia-isolation-');
  const path = `${directory}/secret`;
  await writeFile(path, 'host-only');
  const server = createServer((socket) => socket.end('host'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert(address && typeof address === 'object');
    const raw: unknown = JSON.parse(
      (
        await runArtworkSandbox(
          'isolation-probe.js',
          Buffer.from(JSON.stringify({ mode: 'probe', port: address.port, path })),
        )
      ).toString(),
    );
    assert(raw && typeof raw === 'object');
    const result = raw;
    assert(
      'hostFileVisible' in result &&
        'network' in result &&
        'writable' in result &&
        'status' in result &&
        'limits' in result,
    );
    assert(typeof result.status === 'string' && typeof result.limits === 'string');
    assert.equal(result.hostFileVisible, false);
    assert.equal(result.network, false);
    assert.equal(result.writable, false);
    assert.match(result.status, /CapEff:\s+0000000000000000/);
    assert.match(result.limits, /Max cpu time\s+15\s+16/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
isolatedTest('cgroup memory and whole-unit wall/CPU limits kill misbehaving native children', async () => {
  const { runArtworkSandbox } = await import('../dist/artwork/sandbox.js');
  for (const mode of ['memory', 'cpu', 'hang']) {
    const start = Date.now();
    await assert.rejects(
      runArtworkSandbox('isolation-probe.js', Buffer.from(JSON.stringify({ mode }))),
      (error: Record<string, unknown>) => {
        assert.equal(error.code, 'REJECTED');
        assert.equal(error.reason, mode === 'memory' ? 'TOO_LARGE_TO_PROCESS' : undefined, mode);
        return true;
      },
    );
    assert.ok(Date.now() - start < 22500, `${mode} did not terminate promptly`);
  }
});
isolatedTest('a crafted SVG is refused as its own fault and a large ordinary one passes', async () => {
  const file = (body: string) =>
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20">${body}</svg>`);
  const mebibyte = 1024 * 1024;
  const classes = file(`<g class="${'ab '.repeat(mebibyte / 3 - 1)}"/>`.repeat(18));
  await assert.rejects(inspectArtwork(classes), { code: 'REJECTED', reason: undefined });
  // The parser itself runs out of JavaScript heap here, before the policy sees any text.
  const parserCrash = file(`<title><![CDATA[${'] '.repeat(9 * mebibyte)}]]></title>`);
  await assert.rejects(inspectArtwork(parserCrash), { code: 'REJECTED', reason: 'TOO_LARGE_TO_PROCESS' });
  const path = (i: number) => `<path id="p${i}" class="st${i % 40} cls" d="M${i % 40} 0${'l1.25 2.5'.repeat(120)}z"/>`;
  const ordinary = file(Array.from({ length: 15_000 }, (_, i) => path(i)).join('\r\n'));
  assert.ok(ordinary.length > 15 * mebibyte && ordinary.length < MAX_BYTES);
  assert.equal((await inspectArtwork(ordinary)).mimeType, 'image/svg+xml');
});
isolatedTest('a crash after the start is the fault of the file; a stop from outside is not', async () => {
  const end = (signal: string) =>
    runArtworkSandbox('isolation-probe.js', Buffer.from(JSON.stringify({ mode: 'signal', signal })));
  for (const signal of ['SIGILL', 'SIGTRAP', 'SIGABRT', 'SIGFPE', 'SIGSEGV'])
    await assert.rejects(end(signal), { code: 'REJECTED', reason: undefined }, signal);
  for (const signal of ['SIGTERM', 'SIGKILL', 'SIGBUS'])
    await assert.rejects(end(signal), { code: 'UNAVAILABLE' }, signal);
});
let fixtures: Promise<{ heavy: Record<string, Buffer>; baseline: Record<string, Buffer> }> | undefined;
function nearLimitFixtures() {
  fixtures ??= (async () => {
    const { default: sharp } = await import('sharp');
    const side = 7071;
    const noise = Buffer.alloc(64 * 64 * 4);
    for (let i = 0; i < noise.length; i++) noise[i] = (i * 2654435761) >>> 24;
    const tile = (channels: 3 | 4) =>
      sharp(noise.subarray(0, 64 * 64 * channels), { raw: { width: 64, height: 64, channels } }).resize(side, side, {
        kernel: 'nearest',
      });
    // Scale in CMYK after converting the small tile: converting 50 MP through the colour profile
    // takes ~20 s.
    const cmykTile = await tile(3).resize(64, 64).toColourspace('cmyk').jpeg().toBuffer();
    const cmyk = () =>
      sharp(cmykTile).pipelineColourspace('cmyk').resize(side, side, { kernel: 'nearest' }).toColourspace('cmyk');
    return {
      heavy: {
        'progressive JPEG 4:4:4': await tile(3).jpeg({ progressive: true, chromaSubsampling: '4:4:4' }).toBuffer(),
        'progressive CMYK JPEG': await cmyk().jpeg({ progressive: true }).toBuffer(),
        'interlaced RGBA PNG': await tile(4).png({ progressive: true }).toBuffer(),
        'interlaced 16-bit RGBA PNG': await tile(4).toColourspace('rgb16').png({ progressive: true }).toBuffer(),
      },
      baseline: {
        'CMYK JPEG': await cmyk().jpeg().toBuffer(),
        '16-bit RGBA PNG': await tile(4).toColourspace('rgb16').png().toBuffer(),
      },
    };
  })();
  return fixtures;
}
isolatedTest('valid images at the pixel limit pass inspection within the per-job memory budget', async () => {
  const { default: sharp } = await import('sharp');
  const { heavy, baseline } = await nearLimitFixtures();
  for (const [name, source] of Object.entries({ ...heavy, ...baseline })) {
    const metadata = await sharp(source).metadata();
    assert.ok(source.length <= MAX_BYTES, `${name} must be a valid upload size`);
    assert.equal(metadata.isProgressive ?? false, !!/progressive|interlaced/.exec(name), name);
    if (/CMYK/.test(name)) assert.equal(metadata.space, 'cmyk', name);
    if (/16-bit/.test(name)) assert.equal(metadata.depth, 'ushort', name);
    const result = await inspectArtwork(source);
    assert.deepEqual([result.width, result.height], [7071, 7071], name);
    assert.equal(result.originalSha256, createHash('sha256').update(source).digest('hex'), name);
    assert.equal((await sharp(result.preview).metadata()).width, 512, name);
  }
});
isolatedTest('valid images killed by a too-small memory budget are rejected as too large to process', async () => {
  // They peak at several times 128 MiB (spec §12.2), so a decoder upgrade cannot make this flaky.
  for (const [name, source] of Object.entries((await nearLimitFixtures()).heavy))
    await assert.rejects(
      runArtworkSandbox('child.js', source, undefined, { memoryMaxMiB: 128 }),
      { code: 'REJECTED', reason: 'TOO_LARGE_TO_PROCESS' },
      name,
    );
});
isolatedTest('a test budget can only lower the per-job memory limit', async () => {
  const { ARTWORK_JOB_MEMORY_MAX_MIB } = await import('../dist/artwork/sandbox.js');
  for (const memoryMaxMiB of [ARTWORK_JOB_MEMORY_MAX_MIB + 1, 4096, 0, 1.5])
    await assert.rejects(runArtworkSandbox('child.js', svg, undefined, { memoryMaxMiB }), { code: 'UNAVAILABLE' });
});
isolatedTest('abort cancels isolated work and never returns success', async () => {
  const { runArtworkSandbox } = await import('../dist/artwork/sandbox.js');
  const controller = new AbortController();
  const promise = runArtworkSandbox('isolation-probe.js', Buffer.from('{"mode":"hang"}'), controller.signal);
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(promise, /aborted/);
  await assert.rejects(inspectArtwork(svg, { signal: controller.signal }), /aborted/);
});
isolatedTest('cancellation kills descendants, rather than only the launcher', async () => {
  const { runArtworkSandbox } = await import('../dist/artwork/sandbox.js');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const marker = `insignia-child-${crypto.randomUUID()}`;
  const controller = new AbortController();
  const work = runArtworkSandbox(
    'isolation-probe.js',
    Buffer.from(JSON.stringify({ mode: 'tree', marker })),
    controller.signal,
  );
  await new Promise((resolve) => setTimeout(resolve, 400));
  const before = await promisify(execFile)('ps', ['-eo', 'args']);
  assert.ok(before.stdout.includes(marker), 'the real descendant must have started');
  controller.abort();
  await assert.rejects(work, /aborted/);
  const after = await promisify(execFile)('ps', ['-eo', 'args']);
  assert.ok(!after.stdout.includes(marker), 'a descendant survived cgroup cancellation');
});
isolatedTest('animation and oversized raster metadata are rejected before promotion', async () => {
  const { default: sharp } = await import('sharp');
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } })
    .png()
    .toBuffer();
  const crc32 = (data: Uint8Array) => {
    let crc = 0xffffffff;
    for (const byte of data) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
  };
  const bomb = Buffer.from(png);
  bomb.writeUInt32BE(10000, 16);
  bomb.writeUInt32BE(10000, 20);
  bomb.writeUInt32BE(crc32(bomb.subarray(12, 29)), 29);
  await assert.rejects(inspectArtwork(bomb));
  const actl = Buffer.alloc(20);
  actl.writeUInt32BE(8, 0);
  actl.write('acTL', 4);
  actl.writeUInt32BE(2, 8);
  actl.writeUInt32BE(crc32(actl.subarray(4, 16)), 16);
  await assert.rejects(inspectArtwork(Buffer.concat([png.subarray(0, 33), actl, png.subarray(33)])));
});
test('missing OS sandbox never silently executes the decoder unisolated', async () => {
  const previous = process.env.DBUS_SESSION_BUS_ADDRESS;
  process.env.DBUS_SESSION_BUS_ADDRESS = 'unix:path=/tmp/insignia-no-such-bus';
  let promise: ReturnType<typeof inspectArtwork>;
  try {
    promise = inspectArtwork(svg);
  } finally {
    if (previous === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS;
    else process.env.DBUS_SESSION_BUS_ADDRESS = previous;
  }
  await assert.rejects(promise, { code: 'UNAVAILABLE' });
});
isolatedTest(
  'JPEG data after the primary EOI is inert: the primary image is inspected, the original kept',
  async () => {
    const { default: sharp } = await import('sharp');
    const jpeg = await sharp({ create: { width: 8, height: 4, channels: 3, background: 'red' } })
      .jpeg()
      .toBuffer();
    const secondary = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } })
      .jpeg()
      .toBuffer();
    const source = Buffer.concat([jpeg, secondary]);
    const result = await inspectArtwork(source);
    assert.deepEqual([result.width, result.height], [8, 4]);
    assert.equal(result.originalSha256, createHash('sha256').update(source).digest('hex'));
  },
);
isolatedTest('malformed artwork is terminal REJECTED while missing host capability is UNAVAILABLE', async () => {
  await assert.rejects(inspectArtwork(Buffer.from('invalid artwork')), { code: 'REJECTED' });
  await assert.rejects(inspectArtwork(Buffer.alloc(MAX_BYTES + 1)), { code: 'REJECTED' });
});
isolatedTest('representative editor exports, including text, render inside the isolated inspector', async () => {
  const { readFile } = await import('node:fs/promises');
  const { default: sharp } = await import('sharp');
  for (const name of ['illustrator.svg', 'inkscape.svg', 'figma.svg']) {
    const source = await readFile(new URL(`./fixtures/artwork/${name}`, import.meta.url));
    const result = await inspectArtwork(source);
    assert.equal(result.mimeType, 'image/svg+xml', name);
    const preview = await sharp(result.preview).metadata();
    assert.equal(Math.max(preview.width ?? 0, preview.height ?? 0), 512, name);
  }
});
async function inkSpan(preview: Uint8Array): Promise<[number, number] | undefined> {
  const { default: sharp } = await import('sharp');
  const { data, info } = await sharp(preview)
    .flatten({ background: 'white' })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  let first = -1;
  let last = -1;
  for (let x = 0; x < info.width; x++)
    for (let y = 0; y < info.height; y++)
      if ((data[y * info.width + x] ?? 255) < 128) {
        if (first < 0) first = x;
        last = x;
        break;
      }
  return first < 0 ? undefined : [first, last];
}
isolatedTest('SVG text renders real glyphs from the bundled fonts, not missing-glyph boxes', async () => {
  const text = (family: string, glyphs: string) =>
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="100"><rect width="400" height="100" fill="white"/><text x="10" y="70" font-family="${family}" font-size="60" fill="black">${glyphs}</text></svg>`,
    );
  for (const family of ['Arial, sans-serif', 'Helvetica', 'Times New Roman, serif', 'Courier New, monospace']) {
    const narrow = await inkSpan((await inspectArtwork(text(family, 'llll'))).preview);
    const wide = await inkSpan((await inspectArtwork(text(family, 'WWWW'))).preview);
    assert.ok(narrow && wide, `${family}: text produced no dark pixels`);
    // Missing-glyph boxes share one width; real proportional glyphs differ several-fold.
    const ratio = (wide[1] - wide[0]) / (narrow[1] - narrow[0]);
    if (family.includes('Courier')) assert.ok(ratio < 1.3, `${family}: monospace ratio ${ratio}`);
    else assert.ok(ratio > 2.5, `${family}: glyph width ratio ${ratio} looks like missing-glyph boxes`);
  }
});
isolatedTest('SVG fonts stay local: @font-face, @import and url() font sources are rejected', async () => {
  for (const body of [
    "<style>@font-face { font-family: x; src: url('https://example.com/x.woff') }</style><text font-family='x'>A</text>",
    "<style>@font-face { font-family: x; src: local('Arial') }</style><text font-family='x'>A</text>",
    "<style>@import url('https://fonts.googleapis.com/css?family=Roboto');</style><text>A</text>",
    `<text style="font-family: x; src: url('https://example.com/x.woff')">A</text>`,
    '<text font-family="url(https://example.com/x.woff)">A</text>',
  ])
    await assert.rejects(
      inspectArtwork(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20">${body}</svg>`)),
      { code: 'REJECTED' },
      body,
    );
});
