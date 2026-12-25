import { describe, expect, it, vi } from "vitest";
import { getPathMatch } from "next/dist/shared/lib/router/utils/path-match";

vi.stubEnv('SDC_ENV', 'development');
vi.stubEnv('NODE_ENV', 'production');
vi.stubEnv('SDC_SUPABASE_PRODUCTION_URL', 'https://config-prod.supabase.co');
vi.stubEnv('SDC_SUPABASE_DEVELOPMENT_URL', 'https://config-dev.supabase.co');
vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://config-dev.supabase.co');
vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'synthetic-anon');
vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'synthetic-service-role');
vi.stubEnv('SDC_SUPABASE_TEST_MAIL_ENFORCED', 'true');
vi.stubEnv('TRUSTED_CLIENT_IP_HEADER', 'x-real-ip');
vi.stubEnv('SDC_TESTER_IPS', '192.0.2.8');
const { default: nextConfig } = await import('../next.config').finally(() => vi.unstubAllEnvs());

async function cacheControlFor(pathname: string) {
  const rules = (await nextConfig.headers?.()) ?? [];
  const values = rules
    .filter((rule) => getPathMatch(rule.source, { strict: true })(pathname))
    .flatMap((rule) => rule.headers)
    .filter((header) => header.key.toLowerCase() === "cache-control")
    .map((header) => header.value);
  return values.at(-1);
}

describe("next.config Cache-Control", () => {
  it.each(["/", "/login", "/signup", "/dashboard", "/inbox/123", "/settings/team", "/join/abc"])(
    "keeps %s out of shared caches",
    async (pathname) => {
      const value = await cacheControlFor(pathname);
      expect(value).toBe("private, no-store");
      expect(value).not.toMatch(/public|s-maxage|stale-while-revalidate/);
    },
  );

  it("sends no-store on API routes", async () => {
    expect(await cacheControlFor("/api/whatsapp/templates")).toBe("no-store");
  });

  it.each(["/_next/static/chunks/app.js", "/_next/image"])(
    "leaves %s to Next's own caching",
    async (pathname) => {
      expect(await cacheControlFor(pathname)).toBeUndefined();
    },
  );
});
