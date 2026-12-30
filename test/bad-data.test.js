'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { Worker } = require('node:worker_threads');

const maxmind = require('..');

const dataRoot = path.join(__dirname, '../../maxminddb-rust/test-data');
const dataDir = path.join(dataRoot, 'test-data');
const badDataDir = path.join(dataRoot, 'bad-data');
const badDataError = {
  code: 'GenericFailure',
  message:
    "The MaxMind DB file's data section contains bad data (unknown data type or corrupt data)",
};
const modes = [maxmind.MODE_MMAP, maxmind.MODE_MEMORY, maxmind.MODE_BUFFER];
const ip = '1.2.3.4';
const metadataLimit = path.join(
  dataDir,
  'MaxMind-DB-test-metadata-payload-limit.mmdb'
);
const malformedDatabases = [
  'libmaxminddb/libmaxminddb-deep-array-nesting.mmdb',
  'libmaxminddb/libmaxminddb-deep-nesting.mmdb',
  'libmaxminddb/libmaxminddb-metadata-marker-only.mmdb',
  'libmaxminddb/libmaxminddb-offset-integer-overflow.mmdb',
  'libmaxminddb/libmaxminddb-oversized-array.mmdb',
  'libmaxminddb/libmaxminddb-oversized-map.mmdb',
  'libmaxminddb/libmaxminddb-repeated-description-key.mmdb',
  'maxminddb-golang/cyclic-data-structure.mmdb',
  'maxminddb-golang/invalid-bytes-length.mmdb',
  'maxminddb-golang/invalid-data-record-offset.mmdb',
  'maxminddb-golang/invalid-map-key-length.mmdb',
  'maxminddb-golang/invalid-string-length.mmdb',
  'maxminddb-golang/metadata-is-an-uint128.mmdb',
  'maxminddb-golang/unexpected-bytes.mmdb',
];

function lookupMalformedDatabase(reader) {
  try {
    reader.get('1.1.1.1');
    reader.get('128.0.0.1');
    // Traverse records that are not reached by either lookup.
    Array.from(reader.networks());
  } finally {
    reader.close();
  }
}

// Minimal MMDB writer for corrupt databases that are easier to build than to
// patch: a tree with 24-bit records and the given data section.
function encodeControl(type, size, payload = Buffer.alloc(0)) {
  assert(size < 29);
  const control =
    type <= 7
      ? Buffer.from([(type << 5) | size])
      : Buffer.from([size, type - 7]);
  return Buffer.concat([control, payload]);
}

function encodeString(value) {
  const bytes = Buffer.from(value);
  return encodeControl(2, bytes.length, bytes);
}

function encodeUint(type, value) {
  const bytes = [];
  for (let rest = value; rest > 0; rest = Math.floor(rest / 256)) {
    bytes.unshift(rest % 256);
  }
  return encodeControl(type, bytes.length, Buffer.from(bytes));
}

function encodeMap(entries) {
  return Buffer.concat([
    encodeControl(7, entries.length),
    ...entries.flatMap(([key, value]) => [encodeString(key), value]),
  ]);
}

// Unused nodes pad the tree to nodeCount.
function buildDatabase(nodes, data, ipVersion = 4, nodeCount = nodes.length) {
  const usedTree = Buffer.concat(
    nodes.flat().map((record) => {
      const bytes = Buffer.alloc(3);
      bytes.writeUIntBE(record, 0, 3);
      return bytes;
    })
  );
  const metadata = encodeMap([
    ['node_count', encodeUint(6, nodeCount)],
    ['record_size', encodeUint(5, 24)],
    ['ip_version', encodeUint(5, ipVersion)],
    ['database_type', encodeString('Test')],
    ['languages', Buffer.concat([encodeControl(11, 1), encodeString('en')])],
    ['binary_format_major_version', encodeUint(5, 2)],
    ['binary_format_minor_version', encodeUint(5, 0)],
    ['build_epoch', encodeUint(9, 1)],
    ['description', encodeMap([['en', encodeString('Test')]])],
  ]);
  return Buffer.concat([
    usedTree,
    Buffer.alloc((nodeCount - nodes.length) * 6),
    Buffer.alloc(16),
    data,
    Buffer.from('\xab\xcd\xefMaxMind.com', 'latin1'),
    metadata,
  ]);
}

const goodRecord = encodeMap([['a', encodeString('b')]]);

// One node: 0.0.0.0/1 holds `record` and 128.0.0.0/1 holds goodRecord.
function buildDatabaseWithRecord(record) {
  const dataPointer = (offset) => 1 + 16 + offset;
  return buildDatabase(
    [[dataPointer(goodRecord.length), dataPointer(0)]],
    Buffer.concat([goodRecord, record])
  );
}

// An IPv4 database with 2^resultBits networks that are far apart. The search
// for each one visits 2^searchBits nodes. Each network is the upper half of its
// /resultBits and holds goodRecord.
function buildLongSearchDatabase(resultBits, searchBits) {
  // Pad the tree so that the limit of 128 visits per node allows all of them.
  const nodeCount = 2 ** (resultBits + searchBits - 7) + 2 ** resultBits + 32;
  // A full tree of resultBits levels, whose leaves share the next node.
  const search = 2 ** resultBits - 1;
  const nodes = [];
  for (let node = 0; node < search; node += 1) {
    nodes.push([
      Math.min(2 * node + 1, search),
      Math.min(2 * node + 2, search),
    ]);
  }
  // That node has the record on the right, and a search without a result on
  // the left. Each node of the search has the next node on both sides.
  nodes.push([search + 1, nodeCount + 16]);
  while (nodes.length < search + searchBits - 1) {
    nodes.push([nodes.length + 1, nodes.length + 1]);
  }
  nodes.push([nodeCount, nodeCount]);
  return buildDatabase(nodes, goodRecord, 4, nodeCount);
}

// Runs check against a buffer reader and an mmap reader of the database.
async function withBufferAndMmapReaders(database, check) {
  const bufferReader = new maxmind.Reader(database);
  try {
    check(bufferReader);
  } finally {
    bufferReader.close();
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maxminddb-node-'));
  try {
    const file = path.join(dir, 'test.mmdb');
    fs.writeFileSync(file, database);
    const mmapReader = await maxmind.open(file, { mode: maxmind.MODE_MMAP });
    try {
      check(mmapReader);
    } finally {
      mmapReader.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('malformed databases raise bad-data errors through buffer readers', () => {
  for (const database of malformedDatabases) {
    assert.throws(
      () =>
        lookupMalformedDatabase(
          new maxmind.Reader(fs.readFileSync(path.join(badDataDir, database)))
        ),
      badDataError,
      database
    );
  }
});

for (const limit of ['value', 'payload']) {
  for (const cache of [false, { max: 10 }]) {
    test(`${limit} resource limits propagate through lookups (cache ${Boolean(cache)})`, () => {
      const reader = new maxmind.Reader(
        fs.readFileSync(
          path.join(dataDir, `MaxMind-DB-test-decoder-${limit}-limit-over.mmdb`)
        ),
        { cache }
      );
      // path() calls native compilePath(); the resulting get()/getMany()
      // methods call getCompiledPath()/getManyCompiledPath() with that ID.
      const root = reader.path([]);
      try {
        const operations = {
          get: () => reader.get(ip),
          getWithPrefixLength: () => reader.getWithPrefixLength(ip),
          getPath: () => reader.getPath(ip, []),
          getPaths: () => reader.getPaths(ip, [[]]),
          getMany: () => reader.getMany([ip]),
          getManyPath: () => reader.getManyPath([ip], []),
          getManyPaths: () => reader.getManyPaths([ip], [[]]),
          'path.get': () => root.get(ip),
          'path.getMany': () => root.getMany([ip]),
        };
        for (const [name, operation] of Object.entries(operations)) {
          assert.throws(operation, badDataError, name);
        }
        assert.equal(reader.cacheStats().size, 0);

        reader.load(
          fs.readFileSync(path.join(dataDir, 'MaxMind-DB-test-decoder.mmdb'))
        );
        assert.equal(reader.get('1.1.1.1').uint16, 100);
        assert.equal(root.get('1.1.1.1').uint16, 100);
        assert.deepEqual(
          root.getMany(['1.1.1.1']).map((record) => record.uint16),
          [100]
        );
      } finally {
        root.close();
        reader.close();
      }
    });
  }

  for (const mode of modes) {
    test(`${limit} resource limits propagate through iteration in ${mode} mode`, async () => {
      const reader = await maxmind.open(
        path.join(dataDir, `MaxMind-DB-test-decoder-${limit}-limit-over.mmdb`),
        { mode }
      );
      try {
        assert.throws(() => reader.get(ip), badDataError);
        const iterators = [
          reader.networks(),
          reader.within('1.2.3.0/24'),
          reader.networksPath([]),
          reader.withinPath('1.2.3.0/24', []),
          reader.networkPages({ pageSize: 1 }),
          reader.withinPages('1.2.3.0/24', { pageSize: 1 }),
        ];
        for (const iterator of iterators) {
          try {
            assert.throws(() => iterator.next(), badDataError);
          } finally {
            iterator.return();
          }
        }
      } finally {
        reader.close();
      }
    });
  }
}

test('path navigation and decoding share the payload budget', () => {
  const reader = new maxmind.Reader(
    fs.readFileSync(
      path.join(dataDir, 'MaxMind-DB-test-decode-path-shared-budget.mmdb')
    )
  );
  const target = reader.path(['target']);
  try {
    for (const operation of [
      () => reader.getPath(ip, ['target']),
      () => reader.getPaths(ip, [['target']]),
      () => reader.getManyPath([ip], ['target']),
      () => reader.getManyPaths([ip], [['target']]),
      () => target.get(ip),
      () => target.getMany([ip]),
    ]) {
      assert.throws(operation, badDataError);
    }
  } finally {
    target.close();
    reader.close();
  }
});

test('records at the resource limits remain readable', () => {
  for (const fixture of [
    'value-limit',
    'value-limit-pointer-heavy',
    'payload-limit',
  ]) {
    const reader = new maxmind.Reader(
      fs.readFileSync(
        path.join(dataDir, `MaxMind-DB-test-decoder-${fixture}.mmdb`)
      ),
      { cache: false }
    );
    try {
      const record = reader.get(ip);
      assert(Array.isArray(record), fixture);
      if (fixture === 'payload-limit') {
        assert(record.every(Buffer.isBuffer));
        assert.equal(
          record.reduce((size, value) => size + value.length, 0),
          2 << 20
        );
      } else {
        assert.equal(
          record.flat(Infinity).length,
          fixture === 'value-limit' ? 65535 : 32768
        );
      }
      assert.deepEqual(reader.getPath(ip, []), record);
    } finally {
      reader.close();
    }
  }
});

test('metadata resource limits propagate through buffer opens and loads', () => {
  const database = fs.readFileSync(metadataLimit);
  assert.throws(() => new maxmind.Reader(database), badDataError);

  const reader = new maxmind.Reader(
    fs.readFileSync(path.join(dataDir, 'GeoIP2-City-Test.mmdb'))
  );
  try {
    const original = reader.get('81.2.69.142');
    assert.throws(() => reader.load(database), badDataError);
    assert.equal(reader.lastReloadError.message, badDataError.message);
    assert.strictEqual(reader.get('81.2.69.142'), original);
  } finally {
    reader.close();
  }
});

for (const mode of modes) {
  test(`malformed databases raise bad-data errors in ${mode} mode`, async () => {
    for (const database of malformedDatabases) {
      await assert.rejects(
        async () => {
          lookupMalformedDatabase(
            await maxmind.open(path.join(badDataDir, database), { mode })
          );
        },
        badDataError,
        database
      );
    }
  });

  test(`metadata resource limits propagate through opens and reloads in ${mode} mode`, async () => {
    await assert.rejects(
      () => maxmind.open(metadataLimit, { mode }),
      badDataError
    );

    const reader = await maxmind.open(
      path.join(dataDir, 'GeoIP2-City-Test.mmdb'),
      { mode }
    );
    try {
      const original = reader.get('81.2.69.142');
      // Exercise reload failures without replacing an actively mapped file,
      // which Windows prohibits. The existing reader keeps its original map.
      reader._filepath = metadataLimit;

      assert.throws(() => reader.reload(), badDataError);
      assert.equal(reader.lastReloadError.message, badDataError.message);
      assert.strictEqual(reader.get('81.2.69.142'), original);
      await assert.rejects(() => reader.reloadAsync(), badDataError);
      assert.equal(reader.lastReloadError.message, badDataError.message);
      assert.strictEqual(reader.get('81.2.69.142'), original);
    } finally {
      reader.close();
    }
  });

  test(`empty containers at the end of metadata remain readable in ${mode} mode`, async () => {
    for (const container of ['array', 'map']) {
      const reader = await maxmind.open(
        path.join(
          badDataDir,
          'libmaxminddb',
          `libmaxminddb-empty-${container}-last-in-metadata.mmdb`
        ),
        { mode }
      );
      try {
        assert.deepEqual(reader.metadata.description, {});
        assert.deepEqual(reader.metadata.languages, []);
        assert.deepEqual(reader.get('1.1.1.1'), { ip: 'test' });
      } finally {
        reader.close();
      }
    }
  });
}

test('databases without the optional languages metadata key open', () => {
  const database = fs.readFileSync(path.join(dataDir, 'GeoIP2-City-Test.mmdb'));
  const metadataStart = database.lastIndexOf(
    Buffer.from('\xab\xcd\xefMaxMind.com', 'latin1')
  );
  assert(metadataStart > 0);
  const languagesKey = database.indexOf(
    Buffer.from('languages'),
    metadataStart
  );
  assert(languagesKey > metadataStart);
  // Rename the key so the metadata map keeps its size but has no languages.
  database.write('xanguages', languagesKey);

  const reader = new maxmind.Reader(database);
  try {
    assert.deepEqual(reader.metadata.languages, []);
    assert.equal(reader.metadata.databaseType, 'GeoIP2-City');
    assert.equal(reader.get('81.2.69.142').city.names.en, 'London');
  } finally {
    reader.close();
  }
});

test('a search tree deeper than the address raises a database error', async () => {
  // A 33-node left spine: 0.0.0.0 uses all 32 bits without reaching a record.
  const nodeCount = 33;
  const goodPointer = nodeCount + 16;
  const nodes = [];
  for (let node = 0; node < nodeCount; node += 1) {
    nodes.push([node < nodeCount - 1 ? node + 1 : 0, goodPointer]);
  }
  await withBufferAndMmapReaders(
    buildDatabase(nodes, goodRecord),
    (reader) => {
      assert.deepEqual(reader.get('128.0.0.1'), { a: 'b' });
      assert.throws(() => reader.get('0.0.0.0'), badDataError);
      assert.throws(
        () => reader.getMany(['128.0.0.1', '0.0.0.0']),
        badDataError
      );
    }
  );
});

test('network iteration over shared search tree nodes raises a database error', async () => {
  // Both records of each node point to the next node, so 24 nodes give 2^24
  // paths. That is above the limit of 2^20 visits, but few enough that this
  // test fails instead of hanging if the limit is missing.
  const nodeCount = 24;
  const nodes = [];
  for (let node = 1; node <= nodeCount; node += 1) {
    nodes.push([node, node]);
  }
  await withBufferAndMmapReaders(
    buildDatabase(nodes, goodRecord, 6),
    (reader) => {
      const cidr = '2000::/3';
      const iterators = {
        networks: reader.networks(),
        within: reader.within(cidr),
        networksPath: reader.networksPath(['a']),
        withinPath: reader.withinPath(cidr, ['a']),
        networkPages: reader.networkPages({ pageSize: 1 }),
        withinPages: reader.withinPages(cidr, { pageSize: 1 }),
      };
      for (const [name, iterator] of Object.entries(iterators)) {
        assert.throws(() => iterator.next(), badDataError, name);
      }
    }
  );
});

test('a long search returns to JavaScript and keeps its position', async () => {
  // Each of the four networks takes 2^21 visits, more than one native call
  // allows. The cursor checks this directly, since the wrapper hides it.
  await withBufferAndMmapReaders(buildLongSearchDatabase(2, 21), (reader) => {
    const cursor = reader.networks()._cursor;
    assert.deepEqual(cursor.nextPage(1), []);
    assert.equal(cursor.paused, true);
    cursor.close();
    assert.equal(cursor.paused, false);
    assert.deepEqual(cursor.nextPage(1), []);

    const networks = ['32.0.0.0/3', '96.0.0.0/3', '160.0.0.0/3', '224.0.0.0/3'];
    const expected = networks.map((network) => [network, { a: 'b' }]);
    assert.deepEqual([...reader.networks()], expected);
    assert.deepEqual(
      [...reader.networkPages({ pageSize: 3 })],
      [expected.slice(0, 3), expected.slice(3)]
    );
    // Networks in one page share their record, also across native calls.
    const page = reader.networks().nextPage(4);
    assert.equal(new Set(page.map(([, record]) => record)).size, 1);
    assert.deepEqual(
      [...reader.withinPath('128.0.0.0/1', ['a'], { pageSize: 1 })],
      networks.slice(2).map((network) => [network, 'b'])
    );
  });
});

// Reads one page in a worker that is terminated during the read. Returns what
// the worker's code saw after the read, and how long terminate() took.
async function terminateDuringRead(database, read) {
  const lengthAfterRead = new Int32Array(new SharedArrayBuffer(4)).fill(-1);
  const worker = new Worker(
    `
    const { parentPort, workerData } = require('node:worker_threads');
    const maxmind = require(workerData.indexPath);

    const reader = new maxmind.Reader(Buffer.from(workerData.database));
    const iterator = reader.networks();
    parentPort.postMessage('ready');
    const result = ${read};
    workerData.lengthAfterRead[0] = result.length ?? 1;
    `,
    {
      eval: true,
      workerData: {
        indexPath: path.resolve(__dirname, '..'),
        database,
        lengthAfterRead,
      },
    }
  );
  await new Promise((resolve, reject) => {
    worker.on('error', reject);
    worker.on('message', resolve);
  });
  // Let the worker enter the search.
  await new Promise((resolve) => setTimeout(resolve, 100));

  const start = performance.now();
  await worker.terminate();
  return [lengthAfterRead[0], performance.now() - start];
}

test('worker.terminate() stops a long search', async () => {
  // The search visits 2^29 nodes, which takes seconds.
  const database = buildLongSearchDatabase(0, 29);
  const [length, elapsed] = await terminateDuringRead(
    database,
    'iterator.nextPage(1)'
  );
  assert.equal(length, -1);
  assert(elapsed < 1000, `terminate() took ${elapsed} ms`);
});

test('worker.terminate() does not expose an unfinished page', async () => {
  // Each of the 1,024 searches visits 2^19 nodes, so the page is partly filled
  // when the worker stops.
  const database = buildLongSearchDatabase(10, 19);
  for (const read of ['iterator.nextPage(1024)', 'iterator.next()']) {
    const [length] = await terminateDuringRead(database, read);
    assert.equal(length, -1, read);
  }
});

test('iteration continues after a vm timeout', () => {
  // Each of the 64 searches visits 2^20 nodes, so reading them all takes much
  // longer than the timeout.
  const reader = new maxmind.Reader(buildLongSearchDatabase(6, 20));
  const expected = Array.from(reader.networks(), ([network]) => network);
  assert.equal(expected.length, 64);

  const reads = {
    next: (iterator) => {
      const { done, value } = iterator.next();
      return done ? [] : [value];
    },
    nextPage: (iterator) => iterator.nextPage(48),
  };
  for (const [name, read] of Object.entries(reads)) {
    const iterator = reader.networks();
    const records = [];
    // This runs outside the vm context, but the timeout still applies. V8 can
    // stop the loop only before it reads and after it stores the records.
    const readAll = () => {
      for (let count = -1; count !== records.length; ) {
        count = records.length;
        records.push(...read(iterator));
      }
      return true;
    };
    const context = vm.createContext({ readAll });
    let timeouts = 0;
    for (let done = false; !done; ) {
      try {
        done = vm.runInContext('readAll()', context, { timeout: 20 });
      } catch (error) {
        assert.equal(error.code, 'ERR_SCRIPT_EXECUTION_TIMEOUT');
        timeouts += 1;
      }
    }
    assert(timeouts > 0, name);
    assert.deepEqual(
      records.map(([network]) => network),
      expected,
      name
    );
  }
  reader.close();
});

test('map keys stored as bytes raise a database error', async () => {
  const record = Buffer.concat([
    encodeControl(7, 1),
    encodeControl(4, 1, Buffer.from('k')),
    encodeString('v'),
  ]);
  await withBufferAndMmapReaders(buildDatabaseWithRecord(record), (reader) => {
    assert.deepEqual(reader.get('128.0.0.1'), { a: 'b' });
    assert.throws(() => reader.get('1.1.1.1'), badDataError);
  });
});

test('an extended type byte of zero raises a database error', async () => {
  const record = Buffer.from([0x00, 0x00]);
  await withBufferAndMmapReaders(buildDatabaseWithRecord(record), (reader) => {
    assert.deepEqual(reader.get('128.0.0.1'), { a: 'b' });
    assert.throws(() => reader.get('1.1.1.1'), badDataError);
  });
});

test('overflowing extended data types raise a database error', () => {
  const source = fs.readFileSync(
    path.join(dataDir, 'MaxMind-DB-string-value-entries.mmdb')
  );
  const valueOffset = source.indexOf(Buffer.from('1.1.1.1/32'));
  assert(valueOffset > 0);
  assert.equal(source[valueOffset - 1], 0x4a);
  for (let extendedType = 249; extendedType <= 255; extendedType += 1) {
    const database = Buffer.from(source);
    database[valueOffset - 1] = 0;
    database[valueOffset] = extendedType;
    const reader = new maxmind.Reader(database);
    try {
      assert.throws(() => reader.get('1.1.1.1'), badDataError);
      assert.throws(() => reader.getPath('1.1.1.1', []), badDataError);
    } finally {
      reader.close();
    }
  }
});

test(
  'deeply nested corrupt databases fail cleanly on small worker stacks in CI',
  { skip: !process.env.CI },
  async () => {
    const indexPath = path.resolve(__dirname, '..');
    for (const fixture of [
      'libmaxminddb/libmaxminddb-deep-nesting.mmdb',
      'libmaxminddb/libmaxminddb-deep-array-nesting.mmdb',
    ]) {
      const dbPath = path.join(badDataDir, fixture);
      await new Promise((resolve, reject) => {
        const worker = new Worker(
          `
          const assert = require('node:assert/strict');
          const fs = require('node:fs');
          const { workerData } = require('node:worker_threads');
          const maxmind = require(workerData.indexPath);

          const reader = new maxmind.Reader(fs.readFileSync(workerData.dbPath));
          try {
            assert.throws(() => reader.get('1.1.1.1'), workerData.badDataError);
          } finally {
            reader.close();
          }
          `,
          {
            eval: true,
            workerData: { indexPath, dbPath, badDataError },
            resourceLimits: { stackSizeMb: 0.5 },
          }
        );
        worker.on('error', reject);
        worker.on('exit', (code) => {
          if (code === 0) {
            resolve();
          } else {
            reject(new Error(`${fixture} worker exited with code ${code}`));
          }
        });
      });
    }
  }
);
