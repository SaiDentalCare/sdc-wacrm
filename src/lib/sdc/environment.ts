type Environment = Record<string, string | undefined>;

export function assertSdcEnvironment(env: Environment) {
  const profile = env.SDC_ENV;
  const production = profile === 'production';
  if (!profile || !['production', 'development', 'local'].includes(profile) ||
      env.NODE_ENV !== (production ? 'production' : 'development')) {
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
}
