export interface RateLimitOptions {
	capacity: number;
	windowMilliseconds: number;
};

export interface RateLimitResult {
	allowed: boolean;
	remaining: number;
	retryAfterMilliseconds: number;
};

interface RateLimitBucket {
	tokens: number;
	updatedAt: number;
};

export class RateLimiter {
	private readonly capacity: number;
	private readonly windowMilliseconds: number;
	private readonly buckets = new Map<string, RateLimitBucket>();
	private lastPruneAt: number;

	constructor(options: RateLimitOptions) {
		this.capacity = Math.max(1, Math.floor(options.capacity));
		this.windowMilliseconds = Math.max(1, Math.floor(options.windowMilliseconds));
		this.lastPruneAt = Date.now();
	};

	consume(key: string, cost: number = 1): RateLimitResult {
		const now = Date.now();
		this.prune(now);

		const bucket = this.buckets.get(key) ?? {
			tokens: this.capacity,
			updatedAt: now
		};

		const elapsed = Math.max(0, now - bucket.updatedAt);
		const tokens = Math.min(this.capacity, bucket.tokens + (elapsed * this.capacity) / this.windowMilliseconds);

		if (tokens < cost) {
			this.buckets.set(key, {
				tokens,
				updatedAt: now
			});

			return {
				allowed: false,
				remaining: 0,
				retryAfterMilliseconds: Math.max(1, Math.ceil(((cost - tokens) * this.windowMilliseconds) / this.capacity))
			};
		}

		const remaining = tokens - cost;

		this.buckets.set(key, {
			tokens: remaining,
			updatedAt: now
		});

		return {
			allowed: true,
			remaining: Math.floor(remaining),
			retryAfterMilliseconds: 0
		};
	};

	reset(key?: string): void {
		if (key === undefined) this.buckets.clear();
		else this.buckets.delete(key);
	};

	private prune(now: number): void {
		if (now - this.lastPruneAt < this.windowMilliseconds) return;

		this.lastPruneAt = now;

		for (const [key, bucket] of this.buckets) {
			if (now - bucket.updatedAt >= this.windowMilliseconds * 2) this.buckets.delete(key);
		}
	};
};