import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import * as Sentry from '@sentry/node';
import { AppModule } from './app.module';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { configureUploadServing } from './uploads/uploads.util';

async function bootstrap() {
  // Part 6, §P: Sentry error tracking. A no-op if SENTRY_DSN isn't set
  // (e.g. local dev) - never a hard requirement to run the app.
  if (process.env.SENTRY_DSN) {
    Sentry.init({ dsn: process.env.SENTRY_DSN });
  }

  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  // Part 4, H.1: versioned API surface.
  app.setGlobalPrefix('api/v1');

  // Sprint 26: owner-uploaded images, read-only at /uploads/* (outside
  // the api/v1 prefix - static files, not API routes).
  configureUploadServing(app);

  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));

  // Permissive for local dev; tightened when the Next.js origin is
  // known for real (staging/production config, Part 6 §P).
  // Optional CORS_ORIGINS (comma-separated) restricts the allowed origins;
  // unset keeps the permissive default above.
  const corsOrigins = (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  app.enableCors({ origin: corsOrigins.length ? corsOrigins : true, credentials: true });

  const port = process.env.API_PORT ?? 3001;
  // Optional API_HOST binds one interface (e.g. 127.0.0.1); unset keeps
  // the default of listening on all interfaces.
  const host = process.env.API_HOST?.trim();
  if (host) {
    await app.listen(port, host);
  } else {
    await app.listen(port);
  }
  Logger.log(
    `API listening on ${host ?? 'all interfaces'}:${port} (prefix: /api/v1)` +
      (corsOrigins.length ? `, CORS origins: ${corsOrigins.join(', ')}` : ''),
    'Bootstrap',
  );
}
bootstrap();
