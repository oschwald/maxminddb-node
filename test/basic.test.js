'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const maxmind = require('..');
const pkg = require('../package.json');

const dataDir = path.join(
  __dirname,
  '../../maxminddb-rust/test-data/test-data'
);

test('loads native binding', () => {
  assert.equal(maxmind.nativeVersion(), pkg.version);
  assert.equal(maxmind.NativeReader, undefined);
  assert.equal(maxmind.NativeNetworkCursor, undefined);
  assert.equal(maxmind.openReader, undefined);
  assert.equal(maxmind.openReaderAsync, undefined);
});

test('validates IP addresses', () => {
  assert.equal(maxmind.validate('64.4.4.4'), true);
  assert.equal(maxmind.validate('2001:4860:0:1001::3004:ef68'), true);
  assert.equal(maxmind.validate('whhaaaazza'), false);
});

test('validate() rejects IPv6 zone identifiers that get() rejects', async () => {
  const reader = await maxmind.open(path.join(dataDir, 'GeoIP2-City-Test.mmdb'));
  for (const ip of ['fe80::1%eth0', 'fe80::1%1', '::ffff:1.2.3.4%en0']) {
    assert.equal(maxmind.validate(ip), false, ip);
    assert.throws(() => reader.get(ip), /Invalid IP address/, ip);
  }
  assert.equal(maxmind.validate('fe80::1'), true);
  assert.equal(reader.get('fe80::1'), null);
});

test('opens database and looks up records', async () => {
  const reader = await maxmind.open(path.join(dataDir, 'GeoIP2-City-Test.mmdb'));

  assert.equal(reader.metadata.databaseType, 'GeoIP2-City');
  assert(reader.metadata.buildEpoch instanceof Date);
  assert.equal(reader.get('1.1.1.1'), null);
  assert.equal(reader.get('175.16.199.1').country.iso_code, 'CN');
});

test('constructs reader from buffer', () => {
  const buffer = fs.readFileSync(path.join(dataDir, 'GeoIP2-City-Test.mmdb'));
  const reader = new maxmind.Reader(buffer);

  assert.equal(reader.get('175.16.199.1').country.iso_code, 'CN');
});

test('caches materialized records by data offset', async () => {
  const reader = await maxmind.open(path.join(dataDir, 'GeoIP2-City-Test.mmdb'));

  assert.deepEqual(reader.cacheStats(), {
    enabled: true,
    size: 0,
    capacity: 10000,
    hits: 0,
    misses: 0,
    inserts: 0,
    evictions: 0,
  });

  const first = reader.get('175.16.199.1');
  assert.strictEqual(reader.get('175.16.199.1'), first);
  assert.strictEqual(reader.getWithPrefixLength('175.16.199.1')[0], first);
  assert.deepEqual(reader.cacheStats(), {
    enabled: true,
    size: 1,
    capacity: 10000,
    hits: 2,
    misses: 1,
    inserts: 1,
    evictions: 0,
  });

  reader.clearCache();
  assert.equal(reader.cacheStats().size, 0);
  assert.notStrictEqual(reader.get('175.16.199.1'), first);
  assert.deepEqual(reader.cacheStats(), {
    enabled: true,
    size: 1,
    capacity: 10000,
    hits: 2,
    misses: 2,
    inserts: 2,
    evictions: 0,
  });

  const uncached = await maxmind.open(path.join(dataDir, 'GeoIP2-City-Test.mmdb'), {
    cache: false,
  });
  assert.deepEqual(uncached.cacheStats(), {
    enabled: false,
    size: 0,
    capacity: 0,
    hits: 0,
    misses: 0,
    inserts: 0,
    evictions: 0,
  });
  uncached.clearCache();
  assert.notStrictEqual(
    uncached.get('175.16.199.1'),
    uncached.get('175.16.199.1')
  );
});

test('rejects invalid cache sizes', () => {
  const buffer = fs.readFileSync(path.join(dataDir, 'GeoIP2-City-Test.mmdb'));
  assert.throws(
    () => new maxmind.Reader(buffer, { cache: { max: 0 } }),
    /positive 32-bit integer/
  );
});

test('evicts least recently used records at small capacities', () => {
  const buffer = fs.readFileSync(path.join(dataDir, 'GeoIP2-City-Test.mmdb'));
  const reader = new maxmind.Reader(buffer, { cache: { max: 1 } });

  const first = reader.get('175.16.199.1');
  const second = reader.get('81.2.69.160');
  assert.notEqual(first, null);
  assert.notEqual(second, null);
  assert.deepEqual(reader.cacheStats(), {
    enabled: true,
    size: 1,
    capacity: 1,
    hits: 0,
    misses: 2,
    inserts: 2,
    evictions: 1,
  });
  assert.strictEqual(reader.get('81.2.69.160'), second);
  assert.notStrictEqual(reader.get('175.16.199.1'), first);
  assert.equal(reader.cacheStats().size, 1);
  assert.equal(reader.cacheStats().evictions, 2);
});

test('does not preallocate large record caches', () => {
  // Run in a child process: before the fix, the largest accepted cache.max
  // aborted Node while allocating the cache, which JS cannot catch.
  const script = `
    const fs = require('node:fs');
    const maxmind = require(${JSON.stringify(path.join(__dirname, '..'))});
    const buffer = fs.readFileSync(${JSON.stringify(
      path.join(dataDir, 'GeoIP2-City-Test.mmdb')
    )});
    const results = [];
    for (const max of [50_000_000, 0xffffffff]) {
      const before = process.memoryUsage().rss;
      const reader = new maxmind.Reader(buffer, { cache: { max } });
      const rssGrowth = process.memoryUsage().rss - before;
      const record = reader.get('175.16.199.1');
      const cached = reader.get('175.16.199.1') === record;
      results.push({ rssGrowth, cached, stats: reader.cacheStats() });
      reader.close();
    }
    process.stdout.write(JSON.stringify(results));
  `;
  const result = spawnSync(process.execPath, ['-e', script], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);

  const [medium, largest] = JSON.parse(result.stdout);
  for (const [entry, max] of [
    [medium, 50_000_000],
    [largest, 0xffffffff],
  ]) {
    // Preallocating 50,000,000 entries added about 67 MB of RSS. Opening now
    // adds next to nothing, so a wide margin keeps this stable across
    // platforms; the Rust unit test checks the constructor directly.
    assert(
      entry.rssGrowth < 32 * 1024 * 1024,
      `cache.max ${max} grew RSS by ${entry.rssGrowth} bytes`
    );
    assert.equal(entry.cached, true);
    assert.equal(entry.stats.capacity, max);
    assert.equal(entry.stats.size, 1);
    assert.equal(entry.stats.hits, 1);
  }
});

test('returns prefix length', async () => {
  const reader = await maxmind.open(
    path.join(dataDir, 'MaxMind-DB-test-ipv4-24.mmdb')
  );

  assert.deepEqual(reader.getWithPrefixLength('1.1.1.3'), [
    { ip: '1.1.1.2' },
    31,
  ]);
});

test('looks up selected paths', async () => {
  const reader = await maxmind.open(path.join(dataDir, 'GeoIP2-City-Test.mmdb'));

  assert.equal(reader.getPath('175.16.199.1', ['country', 'iso_code']), 'CN');
  assert.equal(
    reader.getPath('81.2.69.142', ['subdivisions', 0, 'iso_code']),
    'ENG'
  );
  assert.equal(
    reader.getPath('81.2.69.142', ['subdivisions', -1, 'iso_code']),
    'ENG'
  );
  assert.equal(reader.getPath('1.1.1.1', ['country', 'iso_code']), null);
});

test('reuses compiled paths', async () => {
  const reader = await maxmind.open(path.join(dataDir, 'GeoIP2-City-Test.mmdb'));
  const country = reader.path(['country', 'iso_code']);

  assert(country instanceof maxmind.PathLookup);
  assert(Object.isFrozen(country.path));
  assert.deepEqual(country.path, ['country', 'iso_code']);
  assert.equal(country.get('175.16.199.1'), 'CN');
  assert.equal(country.get('1.1.1.1'), null);
  assert.deepEqual(
    country.getMany(['1.1.1.1', '175.16.199.1', '81.2.69.142']),
    [null, 'CN', 'GB']
  );
  const pathId = country._pathId;
  country.close();
  assert.throws(() => country.get('175.16.199.1'), /Path lookup is closed/);
  assert.throws(
    () => reader._reader.getCompiledPath('175.16.199.1', pathId),
    /Invalid compiled path id/
  );
});

test('looks up batches', async () => {
  const reader = await maxmind.open(path.join(dataDir, 'GeoIP2-City-Test.mmdb'));
  const ips = ['1.1.1.1', '175.16.199.1', '81.2.69.142'];

  assert.deepEqual(
    reader.getMany(ips).map((record) => record?.country?.iso_code ?? null),
    [null, 'CN', 'GB']
  );
  assert.deepEqual(reader.getManyPath(ips, ['country', 'iso_code']), [
    null,
    'CN',
    'GB',
  ]);
});

test('large batches match per-IP lookups', async () => {
  const database = path.join(dataDir, 'GeoIP2-City-Test.mmdb');
  for (const options of [{}, { cache: false }]) {
    const reader = await maxmind.open(database, options);
    const networks = [...reader.networks()].map(([network]) =>
      network.split('/')[0]
    );
    // Use a batch that spans several native handle scopes and does not end on
    // a scope boundary, including IPs with no record.
    const ips = [];
    for (let i = 0; ips.length < 1_000; i++) {
      ips.push(networks[i % networks.length]);
      if (i % 7 === 0) {
        ips.push('1.1.1.1');
      }
    }
    const paths = [
      ['country', 'iso_code'],
      ['city', 'names', 'en'],
    ];
    const countryCode = reader.path(paths[0]);

    assert.deepEqual(
      reader.getMany(ips),
      ips.map((ip) => reader.get(ip))
    );
    assert.deepEqual(
      reader.getManyPath(ips, paths[0]),
      ips.map((ip) => reader.getPath(ip, paths[0]))
    );
    assert.deepEqual(
      reader.getManyPaths(ips, paths),
      ips.map((ip) => reader.getPaths(ip, paths))
    );
    assert.deepEqual(
      countryCode.getMany(ips),
      ips.map((ip) => countryCode.get(ip))
    );
    reader.close();
  }
});

test('looks up multi-field projections', async () => {
  const reader = await maxmind.open(path.join(dataDir, 'GeoIP2-City-Test.mmdb'));
  const ips = ['1.1.1.1', '175.16.199.1', '81.2.69.142'];
  const paths = [
    ['country', 'iso_code'],
    ['registered_country', 'iso_code'],
    ['continent', 'code'],
    ['city', 'names', 'en'],
    ['location', 'time_zone'],
    ['missing'],
  ];

  assert.deepEqual(reader.getPaths('81.2.69.142', paths), [
    'GB',
    'US',
    'EU',
    'London',
    'Europe/London',
    null,
  ]);
  assert.deepEqual(reader.getManyPaths(ips, paths), [
    [null, null, null, null, null, null],
    ['CN', 'CN', 'AS', 'Changchun', 'Asia/Harbin', null],
    ['GB', 'US', 'EU', 'London', 'Europe/London', null],
  ]);
  assert.deepEqual(reader.getPaths('81.2.69.142', []), []);
  assert.deepEqual(reader.getManyPaths([], paths), []);
});

test('allows reentrant reader access while extracting batch inputs', async () => {
  const database = path.join(dataDir, 'GeoIP2-City-Test.mmdb');
  const operations = [
    (reader, ips) => reader.getMany(ips),
    (reader, ips) => reader.getManyPath(ips, ['country', 'iso_code']),
    (reader, ips) =>
      reader.getManyPaths(ips, [
        ['country', 'iso_code'],
        ['continent', 'code'],
      ]),
    (reader, ips) => {
      const lookup = reader.path(['country', 'iso_code']);
      try {
        return lookup.getMany(ips);
      } finally {
        lookup.close();
      }
    },
  ];

  for (const operation of operations) {
    const reader = await maxmind.open(database);
    let nestedCountry;
    const ips = [];
    Object.defineProperty(ips, 0, {
      get() {
        nestedCountry = reader.get('175.16.199.1').country.iso_code;
        return '81.2.69.142';
      },
    });
    ips.length = 1;

    assert.equal(operation(reader, ips).length, 1);
    assert.equal(nestedCountry, 'CN');
    reader.close();
  }

  const reader = await maxmind.open(database);
  const ips = [];
  Object.defineProperty(ips, 0, {
    get() {
      reader.close();
      return '81.2.69.142';
    },
  });
  ips.length = 1;
  assert.throws(() => reader.getMany(ips), /closed MaxMind DB/);
});

test('iterates networks within a CIDR', async () => {
  const reader = await maxmind.open(path.join(dataDir, 'GeoIP2-City-Test.mmdb'));
  const records = [...reader.within('81.2.69.142/31')];

  assert(records.length > 0);
  assert.deepEqual(records[0], [
    '81.2.69.142/31',
    reader.get('81.2.69.142'),
  ]);
});

test('closes network cursors when iteration stops early', async () => {
  const reader = await maxmind.open(path.join(dataDir, 'GeoIP2-City-Test.mmdb'));
  const iterator = reader.networks();

  for (const _record of iterator) {
    break;
  }

  assert.equal(iterator._done, true);
  assert.deepEqual(iterator.next(), { done: true, value: undefined });
  reader.close();
});

for (const method of ['pages', 'networkPages', 'withinPages']) {
  test(`${method} closes page cursors when iteration finishes`, async (t) => {
    for (const exit of ['return', 'break', 'loop error', 'throw', 'exhaustion']) {
      await t.test(exit, async () => {
        const reader = await maxmind.open(path.join(dataDir, 'GeoIP2-City-Test.mmdb'));
        const cidr = '81.2.69.0/24';
        const iteratorMethod = method === 'networkPages' ? 'networks' : 'within';
        const args = iteratorMethod === 'networks' ? [] : [cidr];
        const expected = [...reader[iteratorMethod](...args)];
        const createIterator = reader[iteratorMethod].bind(reader);
        let iterator;
        reader[iteratorMethod] = (...iteratorArgs) => {
          iterator = createIterator(...iteratorArgs);
          return iterator;
        };
        const pages = method === 'pages'
          ? reader.within(cidr, { pageSize: 3 }).pages(1)
          : method === 'networkPages'
            ? reader.networkPages({ pageSize: 1 })
            : reader.withinPages(cidr, { pageSize: 1 });
        const error = new Error('page consumer failed');

        try {
          if (method === 'pages') {
            // Leave buffered records in iterator._page before stopping page iteration.
            assert.deepEqual(iterator.next().value, expected.shift());
          }
          if (exit === 'return' || exit === 'throw') {
            assert.deepEqual(pages.next().value, expected.slice(0, 1));
            if (exit === 'return') {
              assert.deepEqual(pages.return(), { done: true, value: undefined });
            } else {
              assert.throws(() => pages.throw(error), (caught) => caught === error);
            }
          } else if (exit === 'break') {
            for (const page of pages) {
              assert.deepEqual(page, expected.slice(0, 1));
              break;
            }
          } else if (exit === 'loop error') {
            assert.throws(() => {
              for (const page of pages) {
                assert.deepEqual(page, expected.slice(0, 1));
                throw error;
              }
            }, (caught) => caught === error);
          } else {
            assert.deepEqual([...pages].flat(), expected);
          }

          assert.equal(iterator._done, true);
          assert.deepEqual(iterator._page, []);
          assert.deepEqual(iterator._cursor.nextPage(1), []);
          assert.deepEqual(iterator.next(), { done: true, value: undefined });
          assert.deepEqual(iterator.nextPage(), []);
          assert.deepEqual(pages.next(), { done: true, value: undefined });
          assert.deepEqual(pages.return(), { done: true, value: undefined });
          iterator.close();
          assert.equal(reader.get('81.2.69.142').country.iso_code, 'GB');
        } finally {
          iterator?.close();
          reader.close();
        }
      });
    }
  });

  test(`${method} closes page cursors on decoding errors`, async () => {
    const reader = await maxmind.open(
      path.join(dataDir, 'MaxMind-DB-test-decoder-value-limit-over.mmdb')
    );
    const iteratorMethod = method === 'networkPages' ? 'networks' : 'within';
    const createIterator = reader[iteratorMethod].bind(reader);
    let iterator;
    reader[iteratorMethod] = (...args) => {
      iterator = createIterator(...args);
      return iterator;
    };
    const pages = method === 'pages'
      ? reader.within('1.2.3.0/24', { pageSize: 1 }).pages()
      : method === 'networkPages'
        ? reader.networkPages({ pageSize: 1 })
        : reader.withinPages('1.2.3.0/24', { pageSize: 1 });

    try {
      assert.throws(() => pages.next(), {
        code: 'GenericFailure',
        message: "The MaxMind DB file's data section contains bad data (unknown data type or corrupt data)",
      });
      assert.equal(iterator._done, true);
      assert.deepEqual(iterator._cursor.nextPage(1), []);
      assert.deepEqual(iterator.next(), { done: true, value: undefined });
      assert.deepEqual(pages.next(), { done: true, value: undefined });
    } finally {
      iterator?.close();
      reader.close();
    }
  });
}

test('next and nextPage close network cursors on decoding errors', async () => {
  const reader = await maxmind.open(
    path.join(dataDir, 'MaxMind-DB-test-decoder-value-limit-over.mmdb')
  );
  const badDataError = {
    code: 'GenericFailure',
    message: "The MaxMind DB file's data section contains bad data (unknown data type or corrupt data)",
  };

  try {
    for (const step of [
      (iterator) => iterator.next(),
      (iterator) => iterator.nextPage(1),
      (iterator) => {
        iterator._page = [['1.2.3.0/25', null]];
        return iterator.nextPage(2);
      },
    ]) {
      const iterator = reader.within('1.2.3.0/24', { pageSize: 1 });
      try {
        assert.throws(() => step(iterator), badDataError);
        assert.equal(iterator._done, true);
        assert.deepEqual(iterator._page, []);
        assert.deepEqual(iterator._cursor.nextPage(1), []);
        assert.deepEqual(iterator.next(), { done: true, value: undefined });
        assert.deepEqual(iterator.nextPage(), []);
      } finally {
        iterator.close();
      }
    }
  } finally {
    reader.close();
  }
});

test('invalid page sizes leave the network cursor usable', async () => {
  const reader = await maxmind.open(path.join(dataDir, 'GeoIP2-City-Test.mmdb'));
  const iterator = reader.within('81.2.69.0/24', { pageSize: 1 });

  try {
    for (const pageSize of [0, -1, 1.5, NaN, Infinity, 0x100000000]) {
      assert.throws(() => iterator.nextPage(pageSize), /page size should be a positive 32-bit integer/);
      assert.equal(iterator._done, false);
      const pages = iterator.pages(pageSize);
      assert.equal(iterator._done, false);
      assert.throws(() => pages.next(), /page size should be a positive 32-bit integer/);
      assert.equal(iterator._done, false);
    }
    assert.equal(iterator.nextPage().length, 1);
  } finally {
    iterator.close();
    reader.close();
  }
});

test('returning an unstarted page generator leaves its cursor usable', async () => {
  const reader = await maxmind.open(path.join(dataDir, 'GeoIP2-City-Test.mmdb'));
  const iterator = reader.within('81.2.69.0/24', { pageSize: 1 });

  try {
    const pages = iterator.pages();
    assert.deepEqual(pages.return(), { done: true, value: undefined });
    assert.equal(iterator._done, false);
    assert.equal(iterator.nextPage().length, 1);
  } finally {
    iterator.close();
    reader.close();
  }
});

test('selectively decodes paths while iterating networks', async () => {
  const reader = await maxmind.open(path.join(dataDir, 'GeoIP2-City-Test.mmdb'));
  const iterator = reader.withinPath(
    '81.2.69.142/31',
    ['country', 'iso_code'],
    { pageSize: 1 }
  );

  assert.deepEqual(iterator.path, ['country', 'iso_code']);
  assert(Object.isFrozen(iterator.path));
  assert.deepEqual([...iterator], [['81.2.69.142/31', 'GB']]);
  reader.close();
});

test('reuses shared network records only when caching is enabled', async () => {
  const database = path.join(dataDir, 'GeoIP2-City-Test.mmdb');
  const cached = await maxmind.open(database);
  const cachedRecords = new Map(cached.networks());
  assert.strictEqual(
    cachedRecords.get('81.2.69.160/27'),
    cachedRecords.get('81.2.69.192/28')
  );
  cached.close();

  const uncached = await maxmind.open(database, { cache: false });
  const uncachedRecords = new Map(uncached.networks());
  assert.notStrictEqual(
    uncachedRecords.get('81.2.69.160/27'),
    uncachedRecords.get('81.2.69.192/28')
  );
  uncached.close();
});

test('shares cached network records across a large page', async () => {
  // Keep in sync with VALUES_PER_HANDLE_SCOPE in src/lib.rs.
  const valuesPerHandleScope = 64;
  const reader = await maxmind.open(path.join(dataDir, 'GeoIP2-City-Test.mmdb'));
  const options = { includeAliasedNetworks: true, pageSize: 1_000 };
  const page = reader.networkPages(options).next().value;
  assert.deepEqual(
    page,
    [...reader.networks(options)].slice(0, options.pageSize)
  );

  // The record cache returns one object per data offset, so it tells us which
  // networks share a record. Within a page, those networks must get the same
  // object too, even when they were converted in different handle scopes.
  const firstSeen = new Map();
  let crossScopeMatches = 0;
  for (const [index, [network, record]] of page.entries()) {
    const offsetKey = reader.get(network.split('/')[0]);
    const first = firstSeen.get(offsetKey);
    if (first === undefined) {
      firstSeen.set(offsetKey, { index, record });
      continue;
    }
    assert.strictEqual(record, first.record);
    if (
      Math.floor(index / valuesPerHandleScope) !==
      Math.floor(first.index / valuesPerHandleScope)
    ) {
      crossScopeMatches++;
    }
  }
  assert.equal(
    new Set(page.map(([, record]) => record)).size,
    firstSeen.size
  );
  assert(crossScopeMatches > 0);
  reader.close();
});

test('paginates networks within a CIDR', async () => {
  const reader = await maxmind.open(path.join(dataDir, 'GeoIP2-City-Test.mmdb'));
  const records = [...reader.within('81.2.69.0/24')];

  assert(records.length > 1);

  const iterator = reader.within('81.2.69.0/24', { pageSize: 1 });
  const firstPage = iterator.nextPage();
  assert.deepEqual(firstPage, records.slice(0, 1));

  const secondPage = iterator.nextPage();
  assert.deepEqual(secondPage, records.slice(1, 2));

  const mixedIterator = reader.within('81.2.69.0/24', { pageSize: 2 });
  assert.deepEqual(mixedIterator.next().value, records[0]);
  assert.deepEqual(mixedIterator.nextPage(2), records.slice(1, 3));
  assert.deepEqual([...mixedIterator], records.slice(3));

  assert.deepEqual(
    reader.within('81.2.69.0/24').nextPage(0xffffffff),
    records
  );

  assert.throws(
    () => reader.within('81.2.69.0/24', { pageSize: 0 }),
    /positive 32-bit integer/
  );
});

test('generates network pages within a CIDR', async () => {
  const reader = await maxmind.open(path.join(dataDir, 'GeoIP2-City-Test.mmdb'));
  const records = [...reader.within('81.2.69.0/24')];
  const pages = [...reader.withinPages('81.2.69.0/24', { pageSize: 1 })];

  assert.equal(pages.length, records.length);
  assert.deepEqual(
    pages.flatMap((page) => page),
    records
  );

  const firstNetworkPage = reader.networkPages({ pageSize: 1 }).next().value;
  assert.equal(firstNetworkPage.length, 1);
});

test('network cursors keep a reader snapshot', async () => {
  const reader = await maxmind.open(path.join(dataDir, 'GeoIP2-City-Test.mmdb'));
  const iterator = reader.within('81.2.69.0/24', { pageSize: 1 });

  assert.equal(iterator.nextPage().length, 1);
  reader.close();
  assert.equal(iterator.nextPage().length, 1);

  iterator.close();
  assert.deepEqual(iterator.nextPage(), []);
});

test('closes reader', async () => {
  const dbPath = path.join(dataDir, 'GeoIP2-City-Test.mmdb');
  const reader = await maxmind.open(dbPath);
  const database = fs.readFileSync(dbPath);

  assert.equal(reader.closed, false);
  reader.close();
  assert.equal(reader.closed, true);
  assert.throws(() => reader.get('81.2.69.142'), /closed MaxMind DB/);
  assert.throws(
    () => reader.getPath('81.2.69.142', ['country']),
    /closed MaxMind DB/
  );
  assert.throws(
    () => reader.getWithPrefixLength('81.2.69.142'),
    /closed MaxMind DB/
  );
  assert.throws(() => reader.getMany(['81.2.69.142']), /closed MaxMind DB/);
  assert.throws(
    () => reader.getManyPath(['81.2.69.142'], ['country']),
    /closed MaxMind DB/
  );
  assert.throws(
    () => reader.getPaths('81.2.69.142', [['country']]),
    /closed MaxMind DB/
  );
  assert.throws(
    () => reader.getManyPaths(['81.2.69.142'], [['country']]),
    /closed MaxMind DB/
  );
  assert.throws(() => reader.networks(), /closed MaxMind DB/);
  assert.throws(
    () => reader.within('81.2.69.0/24'),
    /closed MaxMind DB/
  );
  assert.throws(() => reader.load(database), /Cannot load into a closed Reader/);
  assert.throws(() => reader.reload(), /Cannot reload a closed Reader/);
  await assert.rejects(() => reader.reloadAsync(), /Cannot reload a closed Reader/);
  assert.equal(reader.lastReloadError, null);
  assert.equal(reader.closed, true);
  assert.equal(reader.cacheStats().enabled, true);
  assert.doesNotThrow(() => reader.clearCache());

  const ipv4Reader = await maxmind.open(
    path.join(dataDir, 'MaxMind-DB-test-ipv4-24.mmdb')
  );
  ipv4Reader.close();
  assert.throws(() => ipv4Reader.get('2001:db8::1'), /closed MaxMind DB/);
  assert.throws(() => ipv4Reader.getMany(['2001:db8::1']), /closed MaxMind DB/);

  const concurrent = await maxmind.open(dbPath, { mode: maxmind.MODE_MEMORY });
  concurrent._filepath = path.join(dataDir, 'does-not-exist.mmdb');
  const pendingReload = concurrent.reloadAsync();
  concurrent.close();
  await assert.rejects(() => pendingReload, /Cannot reload a closed Reader/);
  assert.equal(concurrent.lastReloadError, null);

  const swapCloseFails = await maxmind.open(dbPath, { mode: maxmind.MODE_MEMORY });
  try {
    const previousNative = swapCloseFails._reader;
    const originalClose = previousNative.close.bind(previousNative);
    previousNative.close = () => {
      throw new Error('close failed');
    };
    try {
      await assert.rejects(() => swapCloseFails.reloadAsync(), /close failed/);
      assert.equal(swapCloseFails.closed, false);
      assert.equal(swapCloseFails.get('81.2.69.142').country.iso_code, 'GB');
      assert.match(swapCloseFails.lastReloadError.message, /close failed/);
    } finally {
      originalClose();
    }
  } finally {
    swapCloseFails.close();
  }
});

test('rejects invalid lookup inputs', async () => {
  const reader = await maxmind.open(path.join(dataDir, 'GeoIP2-City-Test.mmdb'));

  assert.throws(() => reader.get('not an ip'), /Invalid IP address/);
  assert.throws(() => reader.getMany(['81.2.69.142', 'not an ip']), /Invalid IP address/);
  assert.throws(
    () => reader.get('x'.repeat(100)),
    new RegExp(`Invalid IP address: ${'x'.repeat(100)}`)
  );
  const truncatedMultibyteIp = `${'x'.repeat(62)}😀TAIL`;
  assert.throws(
    () => reader.get(truncatedMultibyteIp),
    (error) => {
      assert.equal(error.message, `Invalid IP address: ${truncatedMultibyteIp}`);
      return true;
    }
  );
  assert.throws(() => reader.getMany(['81.2.69.142', 42]), /string/i);
  assert.throws(() => reader.getMany(new Array(1)), /string/i);
  assert.throws(
    () => reader.getPath('81.2.69.142', [null]),
    /String.*f64/
  );
  assert.equal(
    reader.getPath('81.2.69.142', ['subdivisions', Number.MAX_SAFE_INTEGER]),
    null
  );
  assert.equal(
    reader.getPath('81.2.69.142', ['subdivisions', Number.MIN_SAFE_INTEGER]),
    null
  );
  for (const index of [
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    Number.MIN_SAFE_INTEGER - 1,
  ]) {
    assert.throws(
      () => reader.getPath('81.2.69.142', ['subdivisions', index]),
      /path indexes must be finite safe integers/
    );
    assert.throws(
      () => reader.path(['subdivisions', index]),
      /path indexes must be finite safe integers/
    );
  }
  assert.throws(
    () => reader._reader.getCompiledPath('81.2.69.142', 999),
    /Invalid compiled path id: 999/
  );
  assert.throws(() => reader.within('not a cidr'), /Invalid network CIDR/);
  assert.throws(
    () => reader.within('81.2.69.0/24', { pageSize: 0 }),
    /positive 32-bit integer/
  );
});

test('keeps legacy API errors', () => {
  assert.throws(() => maxmind.init(), /Maxmind v2 module has changed API/);
  assert.throws(() => maxmind.openSync(), /Maxmind v2 module has changed API/);
});

test('rejects gzip files in open', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maxminddb-'));
  try {
    const gzipPath = path.join(dir, 'db.mmdb.gz');
    fs.writeFileSync(gzipPath, Buffer.from([0x1f, 0x8b, 0x08, 0x00]));

    for (const mode of [
      maxmind.MODE_MMAP,
      maxmind.MODE_MEMORY,
      maxmind.MODE_BUFFER,
    ]) {
      await assert.rejects(
        () => maxmind.open(gzipPath, { mode }),
        /passing in a file in gzip format/
      );
    }
    assert.throws(
      () => new maxmind.Reader(fs.readFileSync(gzipPath)),
      /passing in a file in gzip format/
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('opens owned-memory modes without Node-side file reads', async () => {
  const originalReadFile = fs.promises.readFile;
  fs.promises.readFile = async () => {
    throw new Error('unexpected Node-side file read');
  };
  try {
    for (const mode of [maxmind.MODE_MEMORY, maxmind.MODE_BUFFER]) {
      const reader = await maxmind.open(
        path.join(dataDir, 'GeoIP2-City-Test.mmdb'),
        { mode }
      );
      assert.equal(reader.get('175.16.199.1').country.iso_code, 'CN');
      reader.close();
    }
  } finally {
    fs.promises.readFile = originalReadFile;
  }
});

test('reloads file-backed readers asynchronously', async () => {
  const sourcePath = path.join(dataDir, 'GeoIP2-City-Test.mmdb');
  for (const mode of [
    maxmind.MODE_MMAP,
    maxmind.MODE_MEMORY,
    maxmind.MODE_BUFFER,
  ]) {
    const reader = await maxmind.open(sourcePath, { mode });
    const previous = reader._reader;
    await reader.reloadAsync();

    assert.notStrictEqual(reader._reader, previous);
    assert.equal(reader.get('175.16.199.1').country.iso_code, 'CN');
    assert.equal(reader.lastReloadError, null);
    reader.close();
  }

  const bufferReader = new maxmind.Reader(fs.readFileSync(sourcePath));
  await assert.rejects(
    () => bufferReader.reloadAsync(),
    /Cannot reload a buffer-backed Reader/
  );
  bufferReader.close();
});

test('keeps the existing reader after an asynchronous reload failure', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maxminddb-'));
  try {
    const sourcePath = path.join(dataDir, 'GeoIP2-City-Test.mmdb');
    const dbPath = path.join(dir, 'GeoIP2-City-Test.mmdb');
    fs.copyFileSync(sourcePath, dbPath);

    const reader = await maxmind.open(dbPath, { mode: maxmind.MODE_MEMORY });
    try {
      const previous = reader._reader;
      fs.writeFileSync(dbPath, Buffer.from('not an mmdb'));

      await assert.rejects(() => reader.reloadAsync(), /bad data/i);
      assert.strictEqual(reader._reader, previous);
      assert(reader.lastReloadError instanceof Error);
      assert.equal(reader.get('175.16.199.1').country.iso_code, 'CN');
    } finally {
      reader.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Holds the result of each asynchronous replacement open until the test
// releases it, so tests can control the order in which overlapping reloads
// finish. The database file is still read as soon as the open starts.
function holdReplacementOpens(reader) {
  const original = reader._openReplacementAsync;
  const held = [];
  reader._openReplacementAsync = function (...args) {
    const opened = original.apply(this, args);
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    held.push({ opened, release });
    held.onOpen?.();
    return opened.then(
      async (value) => {
        await gate;
        return value;
      },
      async (error) => {
        await gate;
        throw error;
      }
    );
  };
  return held;
}

// Delays each asynchronous replacement open, so its file is not read until
// the test releases it.
function deferReplacementReads(reader) {
  const original = reader._openReplacementAsync;
  const deferred = [];
  reader._openReplacementAsync = function (...args) {
    return new Promise((resolve) => {
      deferred.push(resolve);
    }).then(() => original.apply(this, args));
  };
  return deferred;
}

// Waits for an event, because a watched reload first checks the file on the
// libuv thread pool, which can be slow under load. waitForFile() unrefs its
// retry timers, so the timeout also keeps the event loop alive for a retry.
async function waitForHeldOpens(held, count, reload) {
  const opened = new Promise((resolve) => {
    held.onOpen = () => {
      if (held.length >= count) {
        resolve();
      }
    };
    held.onOpen();
  });
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`timed out waiting for ${count} opens`)),
      30_000
    );
  });
  try {
    await Promise.race([opened, reload, timeout]);
  } finally {
    clearTimeout(timer);
  }
  if (held.length < count) {
    throw new Error(
      `reload settled after ${held.length} replacement opens, expected ${count}`
    );
  }
}

const staleReloadModes = [
  maxmind.MODE_MMAP,
  maxmind.MODE_MEMORY,
  maxmind.MODE_BUFFER,
];
const cityPath = path.join(dataDir, 'GeoIP2-City-Test.mmdb');
const countryPath = path.join(dataDir, 'GeoIP2-Country-Test.mmdb');

test('discards an older reloadAsync after a newer reload', async () => {
  for (const mode of staleReloadModes) {
    const reader = await maxmind.open(cityPath, { mode });
    try {
      const held = holdReplacementOpens(reader);
      const pending = reader.reloadAsync();
      const stale = await held[0].opened;

      reader._filepath = countryPath;
      reader.reload();
      assert.equal(reader.metadata.databaseType, 'GeoIP2-Country');

      held[0].release();
      assert.equal(await pending, false);

      assert.equal(stale.closed, true);
      assert.equal(reader.metadata.databaseType, 'GeoIP2-Country');
      assert.equal(reader.get('81.2.69.142').country.iso_code, 'GB');
      assert.equal(reader.get('81.2.69.142').city, undefined);
      assert.equal(reader.lastReloadError, null);
    } finally {
      reader.close();
    }
  }
});

test('discards an older reloadAsync that finishes after a newer one', async () => {
  for (const mode of staleReloadModes) {
    const reader = await maxmind.open(cityPath, { mode });
    try {
      const held = holdReplacementOpens(reader);
      const older = reader.reloadAsync();
      const stale = await held[0].opened;

      reader._filepath = countryPath;
      const newer = reader.reloadAsync();
      const fresh = await held[1].opened;

      held[1].release();
      assert.equal(await newer, true);
      assert.strictEqual(reader._reader, fresh);

      held[0].release();
      assert.equal(await older, false);

      assert.equal(stale.closed, true);
      assert.strictEqual(reader._reader, fresh);
      assert.equal(reader.metadata.databaseType, 'GeoIP2-Country');
      assert.equal(reader.lastReloadError, null);
    } finally {
      reader.close();
    }
  }
});

test('installs an older reloadAsync before a newer one finishes', async () => {
  const reader = await maxmind.open(countryPath, { mode: maxmind.MODE_MEMORY });
  try {
    const held = holdReplacementOpens(reader);
    reader._filepath = cityPath;
    const older = reader.reloadAsync();
    await held[0].opened;
    reader._filepath = countryPath;
    const newer = reader.reloadAsync();
    await held[1].opened;

    held[0].release();
    assert.equal(await older, true);
    assert.equal(reader.metadata.databaseType, 'GeoIP2-City');

    held[1].release();
    assert.equal(await newer, true);
    assert.equal(reader.metadata.databaseType, 'GeoIP2-Country');
    assert.equal(reader.lastReloadError, null);
  } finally {
    reader.close();
  }
});

test('installs a reloadAsync that reads its file after a newer reload', async () => {
  for (const mode of staleReloadModes) {
    const reader = await maxmind.open(cityPath, { mode });
    try {
      const deferred = deferReplacementReads(reader);
      reader._filepath = countryPath;
      const pending = reader.reloadAsync();

      reader._filepath = cityPath;
      reader.reload();
      assert.equal(reader.metadata.databaseType, 'GeoIP2-City');

      deferred[0]();
      assert.equal(await pending, true);

      assert.equal(reader.metadata.databaseType, 'GeoIP2-Country');
      assert.equal(reader.lastReloadError, null);
    } finally {
      reader.close();
    }
  }
});

test('discards an older reloadAsync after a newer load', async () => {
  const countryBuffer = fs.readFileSync(countryPath);
  for (const mode of staleReloadModes) {
    const reader = await maxmind.open(cityPath, { mode });
    try {
      const held = holdReplacementOpens(reader);
      const pending = reader.reloadAsync();
      const stale = await held[0].opened;

      reader.load(countryBuffer);

      held[0].release();
      assert.equal(await pending, false);

      assert.equal(stale.closed, true);
      assert.equal(reader.metadata.databaseType, 'GeoIP2-Country');
      assert.equal(reader.lastReloadError, null);
    } finally {
      reader.close();
    }
  }
});

test('does not record a superseded reloadAsync failure', async () => {
  const reader = await maxmind.open(cityPath, { mode: maxmind.MODE_MEMORY });
  try {
    const held = holdReplacementOpens(reader);
    reader._filepath = path.join(dataDir, 'does-not-exist.mmdb');
    const pending = reader.reloadAsync();
    await assert.rejects(() => held[0].opened);

    reader._filepath = countryPath;
    reader.reload();

    held[0].release();
    await assert.rejects(() => pending);

    assert.equal(reader.metadata.databaseType, 'GeoIP2-Country');
    assert.equal(reader.lastReloadError, null);
  } finally {
    reader.close();
  }
});

test('records a reloadAsync failure that reads after a newer reload', async () => {
  const reader = await maxmind.open(cityPath, { mode: maxmind.MODE_MEMORY });
  try {
    const deferred = deferReplacementReads(reader);
    reader._filepath = path.join(dataDir, 'does-not-exist.mmdb');
    const pending = reader.reloadAsync();

    reader._filepath = countryPath;
    reader.reload();
    assert.equal(reader.lastReloadError, null);

    deferred[0]();
    const error = await pending.then(
      () => assert.fail('expected reloadAsync to reject'),
      (rejection) => rejection
    );

    assert.equal(reader.metadata.databaseType, 'GeoIP2-Country');
    assert.strictEqual(reader.lastReloadError, error);
    assert.equal(Object.hasOwn(error, 'readSequence'), false);

    reader._filepath = path.join(dataDir, 'does-not-exist.mmdb');
    assert.throws(
      () => reader.reload(),
      (thrown) => !Object.hasOwn(thrown, 'readSequence')
    );
    await assert.rejects(
      () => maxmind.open(reader._filepath, { mode: maxmind.MODE_MEMORY }),
      (thrown) => !Object.hasOwn(thrown, 'readSequence')
    );
  } finally {
    reader.close();
  }
});

test('keeps a newer reload failure after an older reloadAsync succeeds', async () => {
  const reader = await maxmind.open(cityPath, { mode: maxmind.MODE_MEMORY });
  try {
    const held = holdReplacementOpens(reader);
    reader._filepath = countryPath;
    const pending = reader.reloadAsync();
    await held[0].opened;

    reader._filepath = path.join(dataDir, 'does-not-exist.mmdb');
    assert.throws(() => reader.reload());
    const newerError = reader.lastReloadError;
    assert(newerError instanceof Error);

    held[0].release();
    assert.equal(await pending, true);

    assert.equal(reader.metadata.databaseType, 'GeoIP2-Country');
    assert.strictEqual(reader.lastReloadError, newerError);
  } finally {
    reader.close();
  }
});

test('clears an earlier failure when a later read installs', async () => {
  const reader = await maxmind.open(cityPath, { mode: maxmind.MODE_MEMORY });
  try {
    const deferred = deferReplacementReads(reader);
    reader._filepath = countryPath;
    const pending = reader.reloadAsync();

    reader._filepath = path.join(dataDir, 'does-not-exist.mmdb');
    assert.throws(() => reader.reload());
    assert(reader.lastReloadError instanceof Error);

    deferred[0]();
    assert.equal(await pending, true);

    assert.equal(reader.metadata.databaseType, 'GeoIP2-Country');
    assert.equal(reader.lastReloadError, null);
  } finally {
    reader.close();
  }
});

test('discards an older reloadAsync after a newer watched reload', async () => {
  const reader = await maxmind.open(cityPath, { mode: maxmind.MODE_MEMORY });
  try {
    const held = holdReplacementOpens(reader);
    const pending = reader.reloadAsync();
    const stale = await held[0].opened;

    let hookCalls = 0;
    reader._watchFilepath = countryPath;
    const watched = reader._reloadWatchedFile(
      countryPath,
      maxmind.MODE_MEMORY,
      () => {
        hookCalls += 1;
      }
    );
    await waitForHeldOpens(held, 2, watched);
    await held[1].opened;
    held[1].release();
    await watched;
    assert.equal(hookCalls, 1);
    assert.equal(reader.metadata.databaseType, 'GeoIP2-Country');

    held[0].release();
    assert.equal(await pending, false);

    assert.equal(stale.closed, true);
    assert.equal(reader.metadata.databaseType, 'GeoIP2-Country');
    assert.equal(reader.lastReloadError, null);
  } finally {
    reader._watchFilepath = null;
    reader.close();
  }
});

test('discards an older watched reload after a newer reload', async () => {
  const reader = await maxmind.open(cityPath, { mode: maxmind.MODE_MEMORY });
  try {
    const held = holdReplacementOpens(reader);
    let hookCalls = 0;
    reader._watchFilepath = cityPath;
    const watched = reader._reloadWatchedFile(
      cityPath,
      maxmind.MODE_MEMORY,
      () => {
        hookCalls += 1;
      }
    );
    await waitForHeldOpens(held, 1, watched);
    const stale = await held[0].opened;

    reader._filepath = countryPath;
    reader.reload();

    held[0].release();
    await watched;

    assert.equal(stale.closed, true);
    assert.equal(hookCalls, 0);
    assert.equal(reader.metadata.databaseType, 'GeoIP2-Country');
    assert.equal(reader.lastReloadError, null);
  } finally {
    reader._watchFilepath = null;
    reader.close();
  }
});

test('unwatches database files on close', async () => {
  const originalWatchFile = fs.watchFile;
  const originalUnwatchFile = fs.unwatchFile;
  const watched = [];
  const unwatched = [];
  const dbPath = path.join(dataDir, 'GeoIP2-City-Test.mmdb');

  fs.watchFile = (filepath, options, listener) => {
    watched.push({ filepath, options, listener });
  };
  fs.unwatchFile = (filepath, listener) => {
    unwatched.push({ filepath, listener });
  };

  try {
    const reader = await maxmind.open(dbPath, { watchForUpdates: true });

    assert.equal(watched.length, 1);
    assert.equal(watched[0].filepath, dbPath);

    reader.close();
    reader.close();

    assert.equal(unwatched.length, 1);
    assert.equal(unwatched[0].filepath, dbPath);
    assert.strictEqual(unwatched[0].listener, watched[0].listener);
  } finally {
    fs.watchFile = originalWatchFile;
    fs.unwatchFile = originalUnwatchFile;
  }
});

test('records and clears watched reload failures', async () => {
  const originalWatchFile = fs.watchFile;
  const originalUnwatchFile = fs.unwatchFile;
  const watched = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maxminddb-'));
  const sourcePath = path.join(dataDir, 'GeoIP2-City-Test.mmdb');
  const dbPath = path.join(dir, 'GeoIP2-City-Test.mmdb');
  const database = fs.readFileSync(sourcePath);
  let hookCalls = 0;
  fs.writeFileSync(dbPath, database);

  fs.watchFile = (filepath, options, listener) => {
    watched.push({ filepath, options, listener });
  };
  fs.unwatchFile = () => {};

  try {
    const reader = await maxmind.open(dbPath, {
      mode: maxmind.MODE_BUFFER,
      watchForUpdates: true,
      watchForUpdatesHook() {
        hookCalls += 1;
      },
    });
    const country = reader.path(['country', 'iso_code']);

    fs.writeFileSync(dbPath, Buffer.from('not an mmdb'));
    watched[0].listener();
    await reader._watchReloadPromise;

    assert(reader.lastReloadError instanceof Error);
    assert.match(reader.lastReloadError.message, /error opening database|bad data|metadata/i);
    assert.equal(hookCalls, 0);
    assert.equal(reader.get('175.16.199.1').country.iso_code, 'CN');

    fs.writeFileSync(dbPath, database);
    watched[0].listener();
    await reader._watchReloadPromise;

    assert.equal(reader.lastReloadError, null);
    assert.equal(hookCalls, 1);
    assert.equal(country.get('175.16.199.1'), 'CN');
    country.close();
    reader.close();
  } finally {
    fs.watchFile = originalWatchFile;
    fs.unwatchFile = originalUnwatchFile;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('coalesces and serializes watched buffer reloads', async () => {
  const originalWatchFile = fs.watchFile;
  const originalUnwatchFile = fs.unwatchFile;
  const watched = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maxminddb-'));
  const sourcePath = path.join(dataDir, 'GeoIP2-City-Test.mmdb');
  const dbPath = path.join(dir, 'GeoIP2-City-Test.mmdb');
  let activeReloads = 0;
  let maxActiveReloads = 0;
  let hookCalls = 0;
  fs.copyFileSync(sourcePath, dbPath);

  const waitForActiveReload = async () => {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      if (activeReloads > 0) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('timed out waiting for active watched reload');
  };

  fs.watchFile = (filepath, options, listener) => {
    watched.push({ filepath, options, listener });
  };
  fs.unwatchFile = () => {};

  try {
    const reader = await maxmind.open(dbPath, {
      mode: maxmind.MODE_BUFFER,
      watchForUpdates: true,
      watchForUpdatesHook() {
        hookCalls += 1;
      },
    });

    const reloadWatchedFile = reader._reloadWatchedFile.bind(reader);
    reader._reloadWatchedFile = async (...args) => {
      activeReloads += 1;
      maxActiveReloads = Math.max(maxActiveReloads, activeReloads);
      await new Promise((resolve) => setTimeout(resolve, 10));
      try {
        return await reloadWatchedFile(...args);
      } finally {
        activeReloads -= 1;
      }
    };

    watched[0].listener();
    await waitForActiveReload();
    watched[0].listener();
    watched[0].listener();
    await reader._watchReloadPromise;

    assert.equal(maxActiveReloads, 1);
    assert.equal(hookCalls, 2);

    watched[0].listener();
    watched[0].listener();
    await reader._watchReloadPromise;

    assert.equal(hookCalls, 3);
    reader.close();
  } finally {
    fs.watchFile = originalWatchFile;
    fs.unwatchFile = originalUnwatchFile;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('validates watchForUpdatesHook before opening database', async () => {
  await assert.rejects(
    () =>
      maxmind.open('/nonexistent/database.mmdb', {
        watchForUpdates: true,
        watchForUpdatesHook: 'not a function',
      }),
    /opts\.watchForUpdatesHook should be a function/
  );
});

test('preserves PathLookup handle state if recompilation fails after reload', async () => {
  const dbPath = path.join(dataDir, 'GeoIP2-City-Test.mmdb');
  const reader = await maxmind.open(dbPath);
  const firstPath = reader.path(['country', 'iso_code']);
  let secondPath;
  try {
    await reader.reloadAsync();
    secondPath = reader.path(['continent', 'code']);
    const replacementReader = reader._reader;
    const originalCompilePath = replacementReader.compilePath;
    replacementReader.compilePath = () => {
      throw new Error('simulated compile failure');
    };
    try {
      assert.throws(() => firstPath.get('81.2.69.142'), /simulated compile failure/);
    } finally {
      replacementReader.compilePath = originalCompilePath;
    }

    // Closing firstPath must not release secondPath's compiled ID on the new reader.
    firstPath.close();
    assert.equal(secondPath.get('81.2.69.142'), 'EU');
  } finally {
    firstPath.close();
    secondPath?.close();
    reader.close();
  }
});

test('supports Symbol.dispose on Reader, PathLookup, and NetworkIterator', async () => {
  const reader = await maxmind.open(path.join(dataDir, 'GeoIP2-City-Test.mmdb'));
  const lookup = reader.path(['country', 'iso_code']);
  const iterator = reader.within('81.2.69.0/24', { pageSize: 1 });

  lookup[Symbol.dispose]();
  assert.throws(() => lookup.get('81.2.69.142'), /Path lookup is closed/);

  iterator[Symbol.dispose]();
  assert.deepEqual(iterator.next(), { done: true, value: undefined });

  reader[Symbol.dispose]();
  assert.equal(reader.closed, true);
});

test('exposes named exports for ESM consumers', async () => {
  const esm = await import(pathToFileURL(path.join(__dirname, '..', 'index.js')).href);

  for (const name of [
    'nativeVersion',
    'NetworkIterator',
    'PathLookup',
    'Reader',
    'init',
    'open',
    'openSync',
    'validate',
    'MODE_AUTO',
    'MODE_MMAP',
    'MODE_MEMORY',
    'MODE_BUFFER',
  ]) {
    assert.strictEqual(esm[name], maxmind[name], `missing ESM named export: ${name}`);
  }
});

test('does not record watchForUpdatesHook errors as lastReloadError', async () => {
  const originalWatchFile = fs.watchFile;
  const originalUnwatchFile = fs.unwatchFile;
  const watched = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maxminddb-'));
  const sourcePath = path.join(dataDir, 'GeoIP2-City-Test.mmdb');
  const dbPath = path.join(dir, 'GeoIP2-City-Test.mmdb');
  fs.copyFileSync(sourcePath, dbPath);

  fs.watchFile = (filepath, options, listener) => {
    watched.push({ filepath, options, listener });
  };
  fs.unwatchFile = () => {};

  try {
    const hookError = new Error('hook failed');
    const asyncHookError = new Error('async hook failed');
    const plainObjectError = { reason: 'x' };
    const cases = [
      {
        hook() {
          throw hookError;
        },
        check(warning) {
          assert.strictEqual(warning, hookError);
        },
      },
      {
        hook() {
          throw null;
        },
        check(warning) {
          assert(warning instanceof Error);
          assert.equal(warning.cause, null);
        },
      },
      {
        hook() {
          throw plainObjectError;
        },
        check(warning) {
          assert(warning instanceof Error);
          assert.strictEqual(warning.cause, plainObjectError);
        },
      },
      {
        async hook() {
          throw asyncHookError;
        },
        check(warning) {
          assert.strictEqual(warning, asyncHookError);
        },
      },
    ];

    for (const { hook, check } of cases) {
      watched.length = 0;
      const warnings = [];
      const onWarning = (warning) => {
        warnings.push(warning);
      };
      process.on('warning', onWarning);
      try {
        const reader = await maxmind.open(dbPath, {
          mode: maxmind.MODE_BUFFER,
          watchForUpdates: true,
          watchForUpdatesHook: hook,
        });
        const previous = reader._reader;
        try {
          watched[0].listener();
          await reader._watchReloadPromise;
          await new Promise(setImmediate);
          await new Promise(setImmediate);
          assert.notStrictEqual(reader._reader, previous);
          assert.equal(reader.lastReloadError, null);
          assert.equal(reader.get('175.16.199.1').country.iso_code, 'CN');
          assert.equal(warnings.length, 1);
          check(warnings[0]);
        } finally {
          reader.close();
        }
      } finally {
        process.off('warning', onWarning);
      }
    }
  } finally {
    fs.watchFile = originalWatchFile;
    fs.unwatchFile = originalUnwatchFile;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
