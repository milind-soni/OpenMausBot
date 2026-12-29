// Secrets the Worker runs without: each one's route answers 501, 503 or 404 until the owner sets it
// (README, "App events"). Not in wrangler.jsonc's secrets.required, which would refuse a deploy without them.
interface Env {
  COMPOSIO_WEBHOOK_SECRET?: string;
  CLOUD_GRANT_SECRET?: string;
  STATS_TOKEN?: string;
  /** Keys the hashes of followed conversations. Changing it unfollows them all. */
  FOLLOW_HASH_KEY?: string;
  /** A var, not in wrangler.jsonc: the Cloud Admin's origin, which wakes a sleeping Cloud for its app events. */
  CLOUD_ADMIN_URL?: string;
}
