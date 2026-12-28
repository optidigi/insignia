export type Environment = 'production' | 'staging' | 'sample';
export const PRODUCTION = 'https://dashboard.insigniacustomizer.com';
export const STAGING = 'https://dashboard-staging.insigniacustomizer.com';

/** Whose data a real dashboard shows, by its own address. Anything we don't know is not production. */
export const environmentOf = (origin: string): Environment => (origin === PRODUCTION ? 'production' : 'staging');
