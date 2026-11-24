const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { constants } = require('node:fs');
const { access, lstat, mkdir, mkdtemp, readdir, realpath, rm, stat } = require('node:fs/promises');
const { delimiter, dirname, isAbsolute, join } = require('node:path');
const { promisify } = require('node:util');
const { parseTrack } = require('./links.cjs');

const execute = promisify(execFile);
const maxBytes = 32 * 1024 * 1024;
const extensions = ['m4a', 'webm'];
const jobKey = entry => entry ? JSON.stringify([entry.id, entry.track.url]) : undefined;

function downloadedTitle(stdout) {
  try {
    const title = JSON.parse(stdout);
    if (typeof title === 'string') return title.trim().slice(0, 2048).toWellFormed() || undefined;
  } catch {
    // Missing title metadata must not prevent playback.
  }
}

async function isExecutable(file) {
  try {
    if (!(await stat(file)).isFile()) return false;
    await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findExecutable() {
  const name = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
  for (const directory of (process.env.PATH || '').split(delimiter)) {
    const path = directory.replace(/^"(.*)"$/, '$1');
    if (!isAbsolute(path)) continue;
    const file = join(path, name);
    if (await isExecutable(file)) return file;
  }
  throw new Error('yt-dlp was not found on PATH. Install it, then reopen the app from a new terminal.');
}

async function clearAbandonedYouTubeAudio(cacheDirectory) {
  let root;
  try {
    if (!(await lstat(cacheDirectory)).isDirectory()) return;
    root = await realpath(cacheDirectory);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^track-[a-z0-9]{6}$/i.test(entry.name)) continue;
    const path = join(root, entry.name);
    try {
      const target = await realpath(path);
      if (dirname(target) !== root || !(await lstat(path)).isDirectory()) continue;
      await rm(path, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('Could not remove an abandoned audio cache entry:', error.code);
    }
  }
}

function createYouTubeAudio(cacheDirectory, { bundledDirectory, prepareTools, find = findExecutable, run = execute } = {}) {
  const jobs = new Map();
  let toolsReady = false;
  const cleaning = new Set();

  async function getTools(signal) {
    if (!bundledDirectory) return { binary: await find(), runtime: ['--js-runtimes', 'node'] };
    const binary = join(bundledDirectory, 'yt-dlp.exe');
    const node = join(bundledDirectory, 'node.exe');
    const haveTools = async () => await isExecutable(binary) && await isExecutable(node);
    const ready = (!prepareTools || toolsReady) && await haveTools();
    if (!ready) {
      if (!prepareTools) throw new Error('The bundled YouTube playback tools are missing. Reinstall Song Request Player.');
      try {
        await prepareTools(signal);
        signal.throwIfAborted();
        if (!await haveTools()) throw new Error('Playback tools are missing after setup.');
        toolsReady = true;
      } catch {
        if (signal.aborted) throw new Error('This playback request is no longer active.');
        throw new Error('Could not prepare the YouTube playback tools. Check your connection to GitHub and nodejs.org, then retry.');
      }
    }
    return { binary, runtime: ['--no-js-runtimes', '--js-runtimes', `node:${node}`] };
  }

  async function download(current) {
    const track = parseTrack(current.entry.track.url);
    if (current.entry.track.provider !== 'youtube' || track.provider !== 'youtube') throw new Error('Choose a YouTube video.');
    const { binary, runtime } = await getTools(current.abort.signal);
    current.abort.signal.throwIfAborted();
    await mkdir(cacheDirectory, { recursive: true, mode: 0o700 });
    current.directory = await mkdtemp(join(cacheDirectory, 'track-'));
    current.abort.signal.throwIfAborted();
    let result;
    try {
      result = await run(binary, [
        '--ignore-config', '--no-plugin-dirs', '--no-playlist', '--no-progress', '--no-cache-dir',
        '--socket-timeout', '10', '--retries', '1', '--fragment-retries', '1', ...runtime,
        '--match-filters', '!is_live & !is_upcoming & duration <= 3600',
        '--max-filesize', String(maxBytes), '--format', 'bestaudio[ext=m4a]/bestaudio[ext=webm]',
        '--no-simulate', '--print', 'after_move:%(title)j',
        '--output', 'track.%(ext)s', '--', track.url
      ], { cwd: current.directory, windowsHide: true, timeout: 60_000, maxBuffer: 256 * 1024, signal: current.abort.signal });
    } catch (error) {
      if (current.abort.signal.aborted) throw new Error('This playback request is no longer active.');
      if (error.code === 'ENOENT') throw new Error('yt-dlp could not be launched. Check your installation.');
      if (error.killed) throw new Error('yt-dlp timed out preparing this track. Retry or skip it.');
      if (bundledDirectory) throw new Error('yt-dlp could not download this track. Retry, try another track, or check for an app update.');
      throw new Error('yt-dlp could not download this track. Check that yt-dlp is up to date and Node.js or Deno is on PATH.');
    }
    current.abort.signal.throwIfAborted();
    for (const extension of extensions) {
      const file = join(current.directory, `track.${extension}`);
      const info = await lstat(file).catch(() => null);
      if (info?.isFile() && info.size > 0 && info.size <= maxBytes) {
        current.file = file;
        current.title = downloadedTitle(result?.stdout);
        return current.id;
      }
    }
    throw new Error('yt-dlp did not return playable audio. Choose a recorded track under one hour and 32 MB.');
  }

  function discard(previous) {
    jobs.delete(previous.key);
    previous.abort.abort();
    const cleanup = previous.result.catch(() => {}).then(async () => {
      if (previous.directory) await rm(previous.directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    }).catch(() => {}).finally(() => cleaning.delete(cleanup));
    cleaning.add(cleanup);
  }

  function clearUnless(...entries) {
    const keys = new Set(entries.map(jobKey));
    for (const job of jobs.values()) {
      if (!keys.has(job.key)) discard(job);
    }
  }

  function prepare(entry) {
    const key = jobKey(entry);
    const existing = jobs.get(key);
    if (existing) return existing.result;
    const current = { entry, key, id: randomUUID(), abort: new AbortController() };
    jobs.set(key, current);
    current.result = download(current).catch(error => {
      if (jobs.get(key) === current) discard(current);
      throw error;
    });
    return current.result;
  }

  return {
    prepare, clearUnless,
    titleFor(entry, id) {
      const job = jobs.get(jobKey(entry));
      if (job && job.id === id) return job.title;
    },
    fileFor(entry, id) {
      const job = jobs.get(jobKey(entry));
      if (job && job.id === id) return job.file;
    },
    close: async () => {
      clearUnless();
      await Promise.all(cleaning);
    }
  };
}

module.exports = { createYouTubeAudio, clearAbandonedYouTubeAudio };
