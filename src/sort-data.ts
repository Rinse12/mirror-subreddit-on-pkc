import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { StateDb } from "./db.js";

// What sorts/sort-data.js reads, keyed by cid
export interface SortDataEntry {
    score: number | null;
    createdUtc: number;
    status: string;
    removedBy: string | null;
    // When the daemon first saw the item gone (or locked): the "most recently flaired first" order of the flair filter
    flairedAt: number | null;
}

export const sortDataPath = (dataDir: string, communityAddress: string) => path.join(dataDir, "sort-data", `${communityAddress}.jsonl`);

// Below this many lines a file is never compacted: rewriting it would save nothing
const MIN_COMPACT_LINES = 1000;

// What the file holds: the JSON of each cid's entry, and how many lines it took to get there
interface Written {
    entries: Map<string, string>;
    lines: number;
}

// Tells the file from one that something else wrote, cut or removed since
async function versionOf(file: string): Promise<string | null> {
    try {
        const { ino, mtimeMs, size } = await fs.stat(file);
        return `${ino}:${mtimeMs}:${size}`;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
    }
}

const line = (cid: string, entry: string) => `[${JSON.stringify(cid)},${entry}]\n`;

// The file as an earlier run left it, null when there is none or it can't be continued. A last line cut off by a
// crash is removed, so the next one doesn't end up glued to it: readers never take a line without its newline.
async function readWritten(file: string): Promise<Written | null> {
    let bytes: Buffer;
    try {
        bytes = await fs.readFile(file);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
    }
    const end = bytes.lastIndexOf("\n") + 1;
    const [header, ...lines] = bytes.toString("utf8", 0, end).split("\n").slice(0, -1);
    const entries = new Map<string, string>();
    try {
        if (typeof JSON.parse(header).generation !== "string") return null;
        for (const text of lines) {
            const [cid, entry] = JSON.parse(text) as [string, SortDataEntry | null];
            if (entry === null) entries.delete(cid);
            else entries.set(cid, JSON.stringify(entry));
        }
    } catch {
        return null;
    }
    if (end < bytes.length) await fs.truncate(file, end);
    return { entries, lines: lines.length };
}

// Writes one community's sort data as the log @pkcprotocol/flair-page-sort reads: a header line, then one line per
// entry, the last one for a cid winning. A run appends only what changed, so the community node reads only that. Once
// the replaced lines outnumber the live ones the file is written anew, atomically and under a new generation, which
// tells the node to read all of it.
export class SortDataWriter {
    private written: (Written & { version: string | null }) | undefined;

    constructor(readonly file: string) {}

    // Returns how many entries changed
    async write(data: ReadonlyMap<string, SortDataEntry>): Promise<number> {
        // Only a file still as this writer left it is taken as known; any other is read again
        const known = this.written && this.written.version === (await versionOf(this.file));
        const before = known ? this.written : await readWritten(this.file);
        // Unknown until the write is through: after a failed one the file is read again
        this.written = undefined;
        const entries = new Map([...data].map(([cid, entry]) => [cid, JSON.stringify(entry)]));
        const changes: string[] = [];
        for (const [cid, entry] of entries) if (before?.entries.get(cid) !== entry) changes.push(line(cid, entry));
        for (const cid of before?.entries.keys() ?? []) if (!entries.has(cid)) changes.push(line(cid, "null"));

        let lines = (before?.lines ?? 0) + changes.length;
        if (!before || (changes.length && lines > Math.max(MIN_COMPACT_LINES, 2 * entries.size))) {
            await this.rewrite(entries);
            lines = entries.size;
        } else if (changes.length) await fs.appendFile(this.file, changes.join(""));
        this.written = { entries, lines, version: await versionOf(this.file) };
        return changes.length;
    }

    private async rewrite(entries: Map<string, string>): Promise<void> {
        await fs.mkdir(path.dirname(this.file), { recursive: true });
        const tmp = `${this.file}.tmp`;
        const header = `${JSON.stringify({ generation: randomUUID() })}\n`;
        await fs.writeFile(tmp, header + [...entries].map(([cid, entry]) => line(cid, entry)).join(""));
        await fs.rename(tmp, this.file);
    }
}

// What the page sorts need to know about every published item of a mirror
export function sortDataOf(db: StateDb, mirror: string): Map<string, SortDataEntry> {
    return new Map(
        db.publishedForSortData(mirror).map((row) => [
            row.cid!,
            {
                score: row.score,
                createdUtc: row.createdUtc,
                status: row.status,
                removedBy: row.removedBy,
                flairedAt: row.status === "up" || row.status === "missing" ? null : row.goneSeenAt
            }
        ])
    );
}
