import fs from 'fs';
import writeFileAtomic from 'write-file-atomic';
import path from 'path';
import timersPromises from 'timers/promises';

import { exponentialBackoff } from './helpers';

let filesBeingSaved = 0;

interface LatestJsonWrite {
    data: unknown;
    promise: Promise<void>;
    resolve: () => void;
    reject: (err: unknown) => void;
}

interface LatestJsonQueue {
    pending?: LatestJsonWrite;
}

const latestJsonQueues = new Map<string, LatestJsonQueue>();

/**
 * Persist the latest state with one active write and one replaceable pending save per path.
 * Pending callers share a promise resolved after their state or a newer state is written.
 * Pending data is held by reference and serialized only when its write starts.
 */
export function writeLatestJson(p: string, data: unknown): Promise<void> {
    const filename = path.resolve(p);
    let queue = latestJsonQueues.get(filename);
    if (queue?.pending) {
        queue.pending.data = data;
        return queue.pending.promise;
    }

    const isNewQueue = queue === undefined;
    if (isNewQueue) {
        queue = {};
        latestJsonQueues.set(filename, queue);
        // Include the whole queue in shutdown flushing, including time between physical writes.
        filesBeingSaved++;
    }

    let resolve: () => void;
    let reject: (err: unknown) => void;
    const promise = new Promise<void>((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
    });
    queue.pending = { data, promise, resolve, reject };
    if (isNewQueue) void drainLatestJson(filename, queue);
    return promise;
}

async function drainLatestJson(filename: string, queue: LatestJsonQueue): Promise<void> {
    try {
        while (queue.pending) {
            const write = queue.pending;
            queue.pending = undefined;
            try {
                await writeFile(filename, write.data, true);
                write.resolve();
            } catch (err) {
                write.reject(err);
                // A failed write must not discard a newer pending state or poison future saves.
            }
        }
    } finally {
        latestJsonQueues.delete(filename);
        filesBeingSaved--;
    }
}

export function readFile(p: string, json: boolean): Promise<any> {
    return new Promise((resolve, reject) => {
        if (!fs.existsSync(p)) {
            resolve(null);
            return;
        }

        fs.readFile(p, { encoding: 'utf8' }, (err, data) => {
            if (err) {
                return reject(err);
            }

            if (json !== true) {
                return resolve(data);
            }

            if (data.length === 0) {
                return resolve(null);
            }

            let parsed;
            try {
                // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
                parsed = JSON.parse(data);
            } catch (err) {
                return reject(err);
            }

            resolve(parsed);
        });
    });
}

export function writeFile(p: string, data: unknown, json: boolean): Promise<void> {
    return new Promise((resolve, reject) => {
        let write;

        if (json === true) {
            write = JSON.stringify(data);
        } else {
            write = data;
        }

        const dir = path.dirname(p);

        if (fs.existsSync(dir)) {
            writeToFile();
        } else {
            fs.mkdir(dir, { recursive: true }, err => {
                if (err) {
                    return reject(err);
                }

                writeToFile();
            });
        }

        function writeToFile(): void {
            filesBeingSaved++;
            let finished = false;
            const finish = (err?: Error): void => {
                if (finished) return;
                finished = true;
                filesBeingSaved--;

                if (err) {
                    return reject(err);
                }

                return resolve(null);
            };
            try {
                // eslint-disable-next-line @typescript-eslint/no-unsafe-argument
                writeFileAtomic(p, write, { encoding: 'utf8' }, finish);
            } catch (err) {
                finish(err as Error);
            }
        }
    });
}

export function deleteFile(p: string): Promise<void> {
    return new Promise((resolve, reject) => {
        if (!fs.existsSync(p)) {
            resolve(null);
            return;
        }

        filesBeingSaved++;
        fs.unlink(p, err => {
            filesBeingSaved--;
            if (err) {
                return reject(err);
            }

            return resolve();
        });
    });
}

export function isWritingToFiles(): boolean {
    return filesBeingSaved !== 0;
}

export function waitForWriting(checks = 0): Promise<void> {
    if (!isWritingToFiles()) {
        return Promise.resolve();
    }

    return new Promise(resolve => {
        void timersPromises.setTimeout(exponentialBackoff(checks, 100)).then(() => {
            resolve(waitForWriting(checks + 1));
        });
    });
}
