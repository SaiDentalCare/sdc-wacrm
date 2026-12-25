type Environment = Record<string, string | undefined>;

export const sessionCookieOptions = { secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/' } as const;

export function isHostedDevelopment(env: Environment) {
  return env.SDC_ENV === 'development' && env.NODE_ENV === 'production';
}

export function hostedConnectOrigin(env: Environment) {
  if (env.NODE_ENV !== 'production') return null;
  if (env.SDC_ENV === 'production') return 'https://connect.saidentalcare.in';
  return isHostedDevelopment(env) ? 'https://dev-connect.saidentalcare.in' : null;
}

export function assertSdcEnvironment(env: Environment) {
  const profile = env.SDC_ENV;
  const production = profile === 'production';
  if (!profile || !['production', 'development', 'local'].includes(profile) ||
      env.NODE_ENV !== (production || isHostedDevelopment(env) ? 'production' : 'development')) {
    throw new Error('Select the matching SDC_ENV and Next.js runtime.');
  }
  const projectUrl = /^https:\/\/[a-z0-9-]+\.supabase\.co$/;
  const productionUrl = env.SDC_SUPABASE_PRODUCTION_URL || '';
  const developmentUrl = env.SDC_SUPABASE_DEVELOPMENT_URL || '';
  if (!projectUrl.test(productionUrl) || !projectUrl.test(developmentUrl) ||
      productionUrl === developmentUrl ||
      env.NEXT_PUBLIC_SUPABASE_URL !== (production ? productionUrl : developmentUrl) ||
      !env.NEXT_PUBLIC_SUPABASE_ANON_KEY || !env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error('Select separate verified Supabase projects and the matching project credentials.');
  }
  if (!production && env.SDC_SUPABASE_TEST_MAIL_ENFORCED !== 'true') {
    throw new Error('Verify invite-only development Supabase Auth and test email recipient restrictions before enabling KareOps.');
  }
  const origin = hostedConnectOrigin(env);
  if (origin && env.NEXT_PUBLIC_SITE_URL !== origin) {
    throw new Error('NEXT_PUBLIC_SITE_URL must match the canonical HTTPS KareOps origin.');
  }
}
