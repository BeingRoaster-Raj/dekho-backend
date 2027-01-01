import { createClient } from "redis";
import { createHash, randomUUID } from "node:crypto";

let client;
const ttl = 30;
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function connectCache() {
    if (!process.env.REDIS_URL || client) return;
    try {
        client = createClient({
            url: process.env.REDIS_URL,
            disableOfflineQueue: true,
            commandOptions: { timeout: 250 },
            socket: { connectTimeout: 2000, reconnectStrategy: n => Math.min(1000 * (n + 1), 30000) }
        });
        client.on("error", () => console.warn("Redis unavailable. Using MongoDB."));
        client.on("ready", () => console.info("Redis cache ready"));
        client.connect().catch(() => console.warn("Redis connection failed. Using MongoDB."));
    } catch {
        console.warn("Invalid Redis configuration. Using MongoDB.");
    }
}

// Changing a generation makes old pages unreachable, even if a slow read finishes after a write.
export function createPageCache(connection, prefix) {
    const generation = scope => prefix + ":version:" + scope;
    let bypassUntil = 0;
    function bypass() {
        bypassUntil = Date.now() + ttl * 1000;
    }

    async function invalidate(scope) {
        const redis = connection();
        if (!redis?.isReady) {
            if (redis) bypass();
            return;
        }
        try {
            await redis.set(generation(scope), randomUUID(), { EX: 86400 });
        } catch {
            bypass();
        }
    }

    async function read(scope, params, load, validate) {
        const redis = connection();
        if (!redis?.isReady || Date.now() < bypassUntil) return load();
        let key, cached;
        try {
            const versions = await redis.mGet([generation(scope), generation("profiles")]);
            key = prefix + ":page:" + digest([scope, versions, params]);
            const raw = await redis.get(key);
            if (raw) cached = JSON.parse(raw);
        } catch {
            bypass();
            return load();
        }
        if (cached && (!validate || await validate(cached))) return cached;

        // MongoDB errors must reach the normal Express error handler.
        const result = await load();
        try {
            const json = JSON.stringify(result);
            if (Buffer.byteLength(json) <= 524288) await redis.set(key, json, { EX: ttl });
        } catch {
            bypass();
        }
        return result;
    }
    return { read, invalidate };
}

export const pages = createPageCache(() => client, "dekho:v1:" + (process.env.REDIS_PREFIX || "default"));
