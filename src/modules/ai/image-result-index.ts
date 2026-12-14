import { watch, type FSWatcher } from 'node:fs';
import { readdir, rm, stat, unlink } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { observeScan } from '../../lib/performance-metrics.js';
import { IMAGE_RESULT_KEY_PATTERN } from './image-result-fallback-core.js';

const RECONCILE_MS = 60_000;
// Only bounds retained metadata. Large stores still use the original scan
// policy instead of imposing a limit on the number of deliverable images.
const MAX_RETAINED_KEYS = 32_768;
const STALE_TEMP_MS = 24 * 60 * 60_000;
const TEMP_FILE = /^(?:\.pending-[a-f0-9]{64}|[a-f0-9]{64}\.(?:png|jpe?g|webp|gif|avif)\.pending|\.mirror-[a-f0-9]{32})$/;
const TEMP_DIR = /^\.image-stage-[a-zA-Z0-9]{6}$/;
type FileInfo = { size: number; mtimeMs: number };

// Only immutable result keys and metadata. The volume remains authoritative.
// Watch first, then list: changes during a scan are replayed after it. A write
// always registers its own key, independently of the OS notification path.
export class ImageResultIndex {
  private readonly files = new Map<string, FileInfo>();
  private readonly dirty = new Set<string>();
  private bytes = 0;
  private oldest = Infinity;
  private watcher: FSWatcher | undefined;
  private reconcileAt = 0;
  private pending: Promise<void> | undefined;
  private closed = false;

  constructor(
    readonly directory: string,
    private readonly ttlMs: number,
    private readonly capacity: number,
    private readonly protectedKey: (key: string) => boolean,
  ) {}

  close() {
    this.closed = true;
    this.watcher?.close();
    this.watcher = undefined;
  }

  private listen() {
    if (this.watcher || this.closed) return;
    try {
      const watcher = watch(this.directory, { persistent: false }, (_, key) => {
        if (this.closed || this.watcher !== watcher) return;
        // Windows may emit the removed directory's absolute name repeatedly
        // instead of an error. Linux can report a self-rename as the basename.
        if (!key || isAbsolute(key) || key === basename(this.directory)) {
          invalidate();
          return;
        }
        if (IMAGE_RESULT_KEY_PATTERN.test(key)) this.schedule(key);
      });
      this.watcher = watcher;
      // A removed volume can keep failing immediately on re-watch. Never
      // resubscribe from the error handler. Retry on the next real write.
      const invalidate = () => {
        if (this.watcher !== watcher) return;
        this.watcher = undefined;
        this.reconcileAt = 0;
        watcher.close();
      };
      watcher.on('error', invalidate);
      watcher.on('close', invalidate);
    } catch {
      // No native directory notifications. Fall back to reconciliation on writes.
      this.watcher = undefined;
    }
  }

  private forget(key: string) {
    const old = this.files.get(key);
    if (old) {
      this.bytes -= old.size;
      this.files.delete(key);
    }
  }

  private async refresh(key: string) {
    const info = await stat(join(this.directory, key)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') this.reconcileAt = 0;
      return null;
    });
    this.forget(key);
    if (info?.isFile()) {
      this.files.set(key, { size: info.size, mtimeMs: info.mtimeMs });
      this.bytes += info.size;
      this.oldest = Math.min(this.oldest, info.mtimeMs);
    }
  }

  private async reconcile() {
    this.listen();
    const started = performance.now();
    this.reconcileAt = Date.now() + RECONCILE_MS;
    this.dirty.clear();
    const entries = await readdir(this.directory, { withFileTypes: true });
    this.files.clear();
    this.oldest = Infinity;
    this.bytes = 0;
    let count = 0;
    for (const item of entries) {
      if (item.isFile()) count++;
      if (item.isFile() && IMAGE_RESULT_KEY_PATTERN.test(item.name)) {
        await this.refresh(item.name);
      } else if ((item.isFile() && TEMP_FILE.test(item.name)) || (item.isDirectory() && TEMP_DIR.test(item.name))) {
        // A crash may leave an unpublished staging file or hard link. Never
        // recurse into other stores, symlinks or arbitrary cache directories.
        const path = join(this.directory, item.name);
        const info = await stat(path).catch(() => null);
        if (info && info.ctimeMs + STALE_TEMP_MS <= Date.now()) {
          await rm(path, { force: true, recursive: item.isDirectory() }).catch(() => {});
        }
      }
    }
    observeScan('result', started, count);
  }

  private async trim() {
    const cutoff = Date.now() - this.ttlMs;
    if (this.bytes <= this.capacity && this.oldest > cutoff) return;
    this.oldest = Infinity;
    const ordered = [...this.files].sort(([a, x], [b, y]) =>
      x.mtimeMs - y.mtimeMs || (a < b ? -1 : a > b ? 1 : 0));
    for (const [key, file] of ordered) {
      if (this.closed) return;
      if (file.mtimeMs > cutoff && this.bytes <= this.capacity) {
        this.oldest = Math.min(this.oldest, file.mtimeMs);
        break;
      }
      const path = join(this.directory, key);
      try {
        const current = await stat(path);
        if (this.protectedKey(key) || current.nlink > 1) {
          this.oldest = Math.min(this.oldest, file.mtimeMs);
          continue;
        }
        if (current.mtimeMs !== file.mtimeMs || current.size !== file.size) {
          this.dirty.add(key);
          return;
        }
        await unlink(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          this.oldest = Math.min(this.oldest, file.mtimeMs);
          continue;
        }
      }
      this.forget(key);
    }
  }

  private run() {
    if (this.pending) return this.pending;
    this.pending = (async () => {
      if (Date.now() >= this.reconcileAt) await this.reconcile();
      do {
        const changed = [...this.dirty];
        this.dirty.clear();
        for (const key of changed) await this.refresh(key);
        await this.trim();
      } while (!this.closed && this.dirty.size);
      if (this.files.size > MAX_RETAINED_KEYS) {
        this.files.clear();
        this.bytes = 0;
        this.reconcileAt = Date.now() + RECONCILE_MS;
        this.watcher?.close();
        this.watcher = undefined;
      }
    })().catch(error => {
      this.reconcileAt = 0;
      this.dirty.clear();
      this.watcher?.close();
      this.watcher = undefined;
      throw error;
    }).finally(() => {
      this.pending = undefined;
      if (this.dirty.size && !this.closed) this.schedule();
    });
    return this.pending;
  }

  async prepare() {
    if (Date.now() >= this.reconcileAt) await this.run();
  }

  schedule(key?: string) {
    if (this.closed) return;
    if (key) this.dirty.add(key);
    if (!this.watcher) this.reconcileAt = 0;
    void this.run().catch(() => {});
  }
}
