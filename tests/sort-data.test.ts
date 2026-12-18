import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { REFRESH_MS, resetSortData, sortData } from "@pkcprotocol/flair-page-sort";
import Logger from "@pkcprotocol/pkc-logger";
import { describe, expect, it, vi } from "vitest";
import { type SortDataEntry, SortDataWriter } from "../src/sort-data.js";

const entry = (score: number): SortDataEntry => ({ score, createdUtc: 1793296000, status: "up", removedBy: null, flairedAt: null });
const entries = (scores: Record<string, number>) => new Map(Object.entries(scores).map(([cid, score]) => [cid, entry(score)]));
const tempFile = () => path.join(mkdtempSync(path.join(os.tmpdir(), "sort-data-")), "sort-data", "c.jsonl");
const generation = (file: string) => JSON.parse(readFileSync(file, "utf8").split("\n")[0]).generation as string;
const lines = (file: string) => readFileSync(file, "utf8").split("\n").length - 2;

// What the community node makes of the file, through the loader it runs
function read(file: string) {
    resetSortData();
    const errors: unknown[] = [];
    const log = Object.assign(() => {}, { error: (...args: unknown[]) => errors.push(args) });
    const { map } = sortData(file, log as never);
    expect(errors).toEqual([]);
    return map;
}

describe("SortDataWriter", () => {
    it("appends what changed, and drops what is gone", async () => {
        const writer = new SortDataWriter(tempFile());
        expect(await writer.write(entries({ QmA: 1, QmB: 2, QmC: 3 }))).toBe(3);
        const first = readFileSync(writer.file, "utf8");
        const next = entries({ QmA: 1, QmB: 20, QmD: 4 });
        expect(await writer.write(next)).toBe(3);
        const text = readFileSync(writer.file, "utf8");
        expect(text.startsWith(first)).toBe(true);
        expect(text.slice(first.length).split("\n").filter(Boolean)).toHaveLength(3);
        expect(read(writer.file)).toEqual(next);
    });

    it("leaves the file alone when nothing changed, after a restart too", async () => {
        const file = tempFile();
        const data = entries({ QmA: 1, QmB: 2 });
        const writer = new SortDataWriter(file);
        await writer.write(data);
        const { mtimeMs, ino, size } = statSync(file);
        expect(await writer.write(data)).toBe(0);
        expect(await new SortDataWriter(file).write(data)).toBe(0);
        expect(statSync(file)).toMatchObject({ mtimeMs, ino, size });
    });

    it("continues the file after a restart, without the line a crash cut off", async () => {
        const file = tempFile();
        await new SortDataWriter(file).write(entries({ QmA: 1, QmB: 2 }));
        const before = generation(file);
        appendFileSync(file, '["QmA",{"sco');
        const next = entries({ QmA: 5, QmB: 2 });
        expect(await new SortDataWriter(file).write(next)).toBe(1);
        expect(generation(file)).toBe(before);
        expect(read(file)).toEqual(next);
    });

    it("is read right by a node that saw the cut-off line before the restart", async () => {
        vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
        try {
            const file = tempFile();
            await new SortDataWriter(file).write(entries({ QmA: 1, QmB: 2 }));
            resetSortData();
            const node = sortData(file, Logger({ namespace: "test:page-sort" }));
            appendFileSync(file, '["QmA",{"score":1');
            await vi.advanceTimersByTimeAsync(REFRESH_MS);
            await new Promise((resolve) => setTimeout(resolve, 50));
            const next = entries({ QmA: 5, QmB: 2 });
            await new SortDataWriter(file).write(next);
            await vi.advanceTimersByTimeAsync(REFRESH_MS);
            await vi.waitFor(() => expect(node.map).toEqual(next));
        } finally {
            vi.useRealTimers();
        }
    });

    it.each([
        ["deleted", (file: string) => rmSync(file)],
        ["emptied", (file: string) => writeFileSync(file, "")],
        ["cut short", (file: string) => truncateSync(file, 60)]
    ])("restores a file that was %s under it, even when nothing changed", async (_, damage) => {
        const writer = new SortDataWriter(tempFile());
        const data = entries({ QmA: 1, QmB: 2 });
        await writer.write(data);
        damage(writer.file);
        await writer.write(data);
        expect(read(writer.file)).toEqual(data);
    });

    it("never mixes the entries of two writers of one file: the last one wins", async () => {
        const file = tempFile();
        const [one, two] = [new SortDataWriter(file), new SortDataWriter(file)];
        await one.write(entries({ QmA: 1, QmB: 2 }));
        await two.write(entries({ QmC: 3 }));
        expect(read(file)).toEqual(entries({ QmC: 3 }));
        await one.write(entries({ QmA: 10, QmB: 2 }));
        expect(read(file)).toEqual(entries({ QmA: 10, QmB: 2 }));
    });

    it.each([
        ["the JSON object of before", JSON.stringify({ QmA: entry(1) })],
        ["an empty file", ""],
        ["a broken line", '{"generation":"a"}\n{ broken\n["QmA",{}]\n']
    ])("starts over on %s", async (_, text) => {
        const file = tempFile();
        await new SortDataWriter(file).write(new Map());
        writeFileSync(file, text);
        const data = entries({ QmA: 1 });
        await new SortDataWriter(file).write(data);
        expect(read(file)).toEqual(data);
    });

    it("writes the file anew, under a new generation, once it holds over twice as many lines as entries", async () => {
        const writer = new SortDataWriter(tempFile());
        const data = (score: number) => entries(Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`Qm${i}`, score])));
        await writer.write(data(0));
        const first = generation(writer.file);
        await writer.write(data(1));
        expect([generation(writer.file), lines(writer.file)]).toEqual([first, 2000]);
        await writer.write(data(2));
        expect(generation(writer.file)).not.toBe(first);
        expect(lines(writer.file)).toBe(1000);
        expect(read(writer.file)).toEqual(data(2));
    });

    it("does not compact a small file over and over", async () => {
        const writer = new SortDataWriter(tempFile());
        await writer.write(entries({ QmA: 0 }));
        const first = generation(writer.file);
        for (let i = 1; i < 50; i++) await writer.write(entries({ QmA: i }));
        expect(generation(writer.file)).toBe(first);
    });
});
