import test from "node:test";
import assert from "node:assert/strict";
import { createClient } from "redis";
import { randomUUID } from "node:crypto";
import { createPageCache } from "../src/utils/pageCache.js";

function fixture() {
    const store = new Map();
    const redis = {
        isReady: true,
        mGet: async keys => keys.map(key => store.get(key) ?? null),
        get: async key => store.get(key),
        set: async (key, value, { EX }) => {
            if (key.includes(":page:")) assert.equal(EX, 30);
            store.set(key, value);
        }
    };
    return { redis, cache: createPageCache(() => redis, "test") };
}

async function exercise(cache) {
    let reads = 0;
    const page = (scope, n = 1) => cache.read(scope, { page: n }, async () => ({ reads: ++reads }));
    assert.deepEqual(await page("videos"), { reads: 1 });
    assert.deepEqual(await page("videos"), { reads: 1 });
    assert.equal((await page("videos", 2)).reads, 2);
    assert.equal((await page("comments:a")).reads, 3);
    assert.equal((await page("comments:b")).reads, 4);
    await cache.invalidate("comments:a");
    assert.equal((await page("comments:a")).reads, 5);
    assert.equal((await page("comments:b")).reads, 4);
    await cache.invalidate("profiles");
    assert.equal((await page("videos")).reads, 6);
    assert.equal((await page("comments:b")).reads, 7);
    await cache.invalidate("videos");
    assert.equal((await page("videos")).reads, 8);
}

test("hits, independent pages, thread and profile invalidation", () => exercise(fixture().cache));
test("visibility rejection reloads instead of returning stale rows", async () => {
    const { cache } = fixture();
    await cache.read("videos", {}, async () => ["hidden"]);
    assert.deepEqual(await cache.read("videos", {}, async () => [], async () => false), []);
});
test("an in-flight query cannot restore invalidated data", async () => {
    const { cache } = fixture();
    const slow = cache.read("videos", {}, async () => {
        await cache.invalidate("videos");
        return ["old"];
    });
    await slow;
    assert.deepEqual(await cache.read("videos", {}, async () => ["new"]), ["new"]);
});
test("disabled and failing Redis pass through; database errors propagate", async () => {
    const { cache, redis } = fixture();
    redis.isReady = false;
    assert.equal(await cache.read("videos", {}, async () => 1), 1);
    redis.isReady = true;
    redis.mGet = async () => { throw Error("offline"); };
    assert.equal(await cache.read("videos", {}, async () => 2), 2);
    await assert.rejects(cache.read("videos", {}, async () => { throw Error("database"); }), /database/);
});
test("failed invalidation bypasses stale results", async () => {
    const { cache, redis } = fixture();
    await cache.read("videos", {}, async () => ["old"]);
    redis.set = async () => { throw Error("offline"); };
    await cache.invalidate("videos");
    assert.deepEqual(await cache.read("videos", {}, async () => ["new"]), ["new"]);
});
test("live Redis integration", { skip: !process.env.TEST_REDIS_URL }, async () => {
    const client = createClient({ url: process.env.TEST_REDIS_URL, socket: { reconnectStrategy: false } });
    await client.connect();
    try {
        await exercise(createPageCache(() => client, "dekho:test:" + randomUUID()));
    } finally {
        client.destroy();
    }
});
