'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const maxmind = require('..');

const dataDir = path.join(
  __dirname,
  '../../maxminddb-rust/test-data/test-data'
);

const fileModes = [maxmind.MODE_MMAP, maxmind.MODE_MEMORY];

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maxminddb-open-errors-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fileError(code, filepath) {
  return (err) => {
    assert(err instanceof Error);
    assert.equal(err.code, code);
    assert.equal(err.path, filepath);
    assert.equal(typeof err.syscall, 'string');
    assert.match(err.message, new RegExp(`^${code}: `));
    assert(
      err.message.endsWith(`, ${err.syscall} '${filepath}'`),
      `message should name the syscall and path: ${err.message}`
    );
    assert.doesNotMatch(err.message, /os error/);
    return true;
  };
}

async function assertOpenFails(filepath, code) {
  for (const mode of fileModes) {
    await assert.rejects(
      () => maxmind.open(filepath, { mode }),
      fileError(code, filepath),
      `open() in ${mode} mode`
    );
    assert.throws(
      () => maxmind.Reader.open(filepath, { mode }),
      fileError(code, filepath),
      `Reader.open() in ${mode} mode`
    );
  }
}

test('open reports ENOENT with path for a missing file', async (t) => {
  const missing = path.join(makeTempDir(t), 'nope.mmdb');
  await assertOpenFails(missing, 'ENOENT');

  await assert.rejects(
    () => maxmind.open(missing),
    (err) => err.syscall === 'open'
  );
});

test('open reports EISDIR with path for a directory', async (t) => {
  const dir = makeTempDir(t);
  await assertOpenFails(dir, 'EISDIR');
});

test(
  'open reports EACCES with path for an unreadable file',
  {
    skip:
      process.platform === 'win32' || process.getuid?.() === 0
        ? 'file permissions are not enforced for this user'
        : false,
  },
  async (t) => {
    const unreadable = path.join(makeTempDir(t), 'unreadable.mmdb');
    fs.copyFileSync(path.join(dataDir, 'GeoIP2-City-Test.mmdb'), unreadable);
    fs.chmodSync(unreadable, 0o000);
    await assertOpenFails(unreadable, 'EACCES');
  }
);

test(
  'open reports EACCES for an unreadable directory',
  {
    skip:
      process.platform === 'win32' || process.getuid?.() === 0
        ? 'file permissions are not enforced for this user'
        : false,
  },
  async (t) => {
    const dir = path.join(makeTempDir(t), 'locked');
    fs.mkdirSync(dir, 0o000);
    try {
      await assertOpenFails(path.join(dir, 'db.mmdb'), 'EACCES');
    } finally {
      // Restore access so the temporary directory can be removed.
      fs.chmodSync(dir, 0o700);
    }
  }
);

test('watched reload of a missing file records ENOENT', async (t) => {
  const dbPath = path.join(makeTempDir(t), 'watched.mmdb');
  fs.copyFileSync(path.join(dataDir, 'GeoIP2-City-Test.mmdb'), dbPath);
  const reader = await maxmind.open(dbPath);
  t.after(() => reader.close());
  reader._watchFilepath = dbPath;
  fs.rmSync(dbPath);

  // waitForFile() unrefs its retry timers, so keep the event loop alive.
  const keepAlive = setInterval(() => {}, 1000);
  try {
    await reader._reloadWatchedFile(dbPath, maxmind.MODE_MMAP);
  } finally {
    clearInterval(keepAlive);
  }
  assert.equal(reader.lastReloadError.code, 'ENOENT');
  assert.equal(reader.lastReloadError.path, dbPath);
});

test('reload errors keep the code and path', async (t) => {
  const dir = makeTempDir(t);
  for (const mode of fileModes) {
    const dbPath = path.join(dir, `reload-${mode}.mmdb`);
    fs.copyFileSync(path.join(dataDir, 'GeoIP2-City-Test.mmdb'), dbPath);
    const reader = await maxmind.open(dbPath, { mode });
    t.after(() => reader.close());
    fs.rmSync(dbPath);

    assert.throws(() => reader.reload(), fileError('ENOENT', dbPath));
    assert.equal(reader.lastReloadError.code, 'ENOENT');
    assert.equal(reader.lastReloadError.path, dbPath);

    await assert.rejects(
      () => reader.reloadAsync(),
      fileError('ENOENT', dbPath)
    );
    assert.equal(reader.lastReloadError.code, 'ENOENT');
    assert.equal(reader.lastReloadError.path, dbPath);
  }
});

// Runs in its own process. Opens the pipe once a reader waits for it, then
// sends a gzip header, which makes the waiting open fail with a known error.
// It exits when its stdin closes, so it cannot outlive the test.
const pipeWriterScript = `
  const fs = require('node:fs');
  const [pipe, startedPath, delay] = process.argv.slice(1);
  const deadline = Date.now() + 10_000;
  process.exitCode = 1;
  process.stdin.resume().on('end', () => process.exit());
  setTimeout(() => {
    fs.writeFileSync(startedPath, '');
    openPipe();
  }, Number(delay));
  function openPipe() {
    let fd;
    try {
      fd = fs.openSync(pipe, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
    } catch (error) {
      // ENXIO means that no reader has the pipe open yet.
      if (error.code !== 'ENXIO' || Date.now() > deadline) {
        throw error;
      }
      setTimeout(openPipe, 10);
      return;
    }
    fs.writeSync(fd, Buffer.from([0x1f, 0x8b]));
    process.exitCode = 0;
  }
`;

const blockedPipePrelude = `
  const assert = require('node:assert/strict');
  const { spawn } = require('node:child_process');
  const { once } = require('node:events');
  const fs = require('node:fs');
  const { setTimeout: sleep } = require('node:timers/promises');
  const [packageDir, pipe, database, writerScript] = process.argv.slice(1);
  const maxmind = require(packageDir);
  const native = Object.values(require.cache).find((module) =>
    module.filename.endsWith('.node')
  ).exports;
  const mode = maxmind.MODE_MEMORY;
  const writerStarted = pipe + '.started';

  // Starts an operation that opens the pipe, and returns once its native open
  // has begun. If the operation settles early, or with another error, the
  // rejected assertion ends this process.
  async function blockOnPipe(operation) {
    const before = native.currentReadSequence();
    const failed = assert.rejects(operation(), /gzip format/);
    const deadline = Date.now() + 10_000;
    while (native.currentReadSequence() === before) {
      assert(Date.now() < deadline, 'the pipe open did not start');
      await sleep(5);
    }
    return { failed };
  }

  function startWriter(delay) {
    return spawn(
      process.execPath,
      ['-e', writerScript, pipe, writerStarted, String(delay)],
      { stdio: ['pipe', 'inherit', 'inherit'] }
    );
  }

  async function finish(blocked, writer) {
    const exited = once(writer, 'exit');
    await blocked.failed;
    writer.stdin.end();
    assert.deepEqual(await exited, [0, null]);
    console.log('done');
  }
`;

// Runs a script in a child process, because a stalled open blocks its event
// loop. The script gets a named pipe, whose open blocks until a writer opens
// it, and the path of an ordinary database.
function runWithBlockedPipe(t, script) {
  const pipe = path.join(makeTempDir(t), 'pipe.mmdb');
  assert.equal(spawnSync('mkfifo', [pipe]).status, 0);
  const result = spawnSync(
    process.execPath,
    [
      '-e',
      `${blockedPipePrelude}\n(async () => {${script}})();`,
      path.join(__dirname, '..'),
      pipe,
      path.join(dataDir, 'GeoIP2-City-Test.mmdb'),
      pipeWriterScript,
    ],
    {
      encoding: 'utf8',
      // The blocked open occupies one worker. Asynchronous opens need another.
      env: { ...process.env, UV_THREADPOOL_SIZE: '2' },
      timeout: 30_000,
      killSignal: 'SIGKILL',
    }
  );
  assert.equal(result.error, undefined, `${result.error}\n${result.stderr}`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'done\n');
}

const skipWithoutPipes =
  process.platform === 'win32' ? 'named pipes need mkfifo' : false;

for (const [name, operation] of [
  ['open', 'maxmind.open(pipe, { mode })'],
  ['reload', 'reader.reloadAsync()'],
]) {
  test(
    `a blocked ${name} does not stall other readers`,
    { skip: skipWithoutPipes },
    (t) => {
      runWithBlockedPipe(
        t,
        `
          const reader = await maxmind.open(database, { mode });
          const other = await maxmind.open(database, { mode });
          reader._filepath = pipe;
          const blocked = await blockOnPipe(() => ${operation});
          // Nothing opens the pipe for writing until these calls return.
          maxmind.Reader.open(database, { mode }).close();
          (await maxmind.open(database, { mode })).close();
          other.reload();
          await other.reloadAsync();
          await finish(blocked, startWriter(0));
        `
      );
    }
  );
}

test(
  'reload waits for an earlier open by the same reader',
  { skip: skipWithoutPipes },
  (t) => {
    runWithBlockedPipe(
      t,
      `
        const reader = await maxmind.open(database, { mode });
        const replacement = await reader._openReplacementAsync(database, mode);
        reader._filepath = pipe;
        const blocked = await blockOnPipe(() => reader.reloadAsync());
        // The older open holds the lock of the reader this replaces, so the
        // replacement must share that lock.
        reader._replaceNativeReader(replacement);
        // The delay gives a reload() that does not wait time to return first.
        const writer = startWriter(500);
        reader._filepath = database;
        reader.reload();
        assert(fs.existsSync(writerStarted), 'reload() did not wait');
        await finish(blocked, writer);
      `
    );
  }
);
