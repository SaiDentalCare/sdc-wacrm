import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
    // fileURLToPath, not URL.pathname: pathname keeps non-ASCII folder names percent-encoded.
    alias: { "@app-messages": fileURLToPath(new URL("./messages/en.json", import.meta.url)) },
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    // Dummy secrets — encryption.ts / webhook-signature.ts read these
    // at module load. Tests never hit a real Meta/Supabase service, so
    // any 32-byte hex / non-empty string will do; keep them lexically
    // identical to the CI build env so behaviour matches.
    env: {
      ENCRYPTION_KEY:
        "0000000000000000000000000000000000000000000000000000000000000000",
      META_APP_SECRET: "test-meta-app-secret",
      // KareOps Connect: deployments keep automated messaging off unless
      // enabled; upstream engine suites test it switched on.
      KAREOPS_AUTOMATED_MESSAGING: "enabled",
      // SDC Phase 6B.5: automations, flows and AI also need their own switch.
      KAREOPS_GENERAL_AUTOMATION: "enabled",
      // KareOps Connect (SDC Phase 6A): deployments are free-only unless
      // paid messaging is enabled; upstream suites send templates and media.
      KAREOPS_PAID_MESSAGING: "enabled",
    },
    clearMocks: true,
    // KareOps Connect: upstream-equivalent policy/consent stubs for upstream suites.
    setupFiles: ["./src/lib/sdc/vitest-setup.ts"],
  },
});
