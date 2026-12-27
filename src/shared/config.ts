function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
}

export const config = {
  databaseUrl: required('DATABASE_URL'),
  redisUrl: required('REDIS_URL'),
  uploadDir: required('UPLOAD_DIR'),
  dbPoolSize: Number(process.env.DB_POOL_SIZE ?? 10),
  port: Number(process.env.PORT ?? 3000),
};
