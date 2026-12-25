type Environment = Record<string, string | undefined>;

export const sessionCookieOptions = { secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/' } as const;

export function isHostedDevelopment(env: Environment) {
  return env.SDC_ENV === 'development' && env.NODE_ENV === 'production';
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
    throw new Error('Verify recipient restrictions for development Supabase Auth email before enabling KareOps.');
  }
  if (isHostedDevelopment(env) && (!/^[a-z0-9-]+$/.test(env.TRUSTED_CLIENT_IP_HEADER || '') || !env.SDC_TESTER_IPS?.trim())) {
    throw new Error('Configure trusted tester ingress for hosted KareOps development.');
  }
}
