// Starts the API from CURRENT SOURCE on 127.0.0.1:3222 (disposable clone only) and runs a Playwright
// script given in SCRIPT (plus SCRIPT_ARGS). No dist rebuild needed.
import { ConsoleLogger, INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { execFileSync } from 'child_process';
import { AppModule } from 'C:/fpwt/FINALPRO-v1-local/apps/api/src/app.module';
import { HttpExceptionFilter } from 'C:/fpwt/FINALPRO-v1-local/apps/api/src/common/filters/http-exception.filter';

// The project's Playwright setup reads OTP codes from the API's stdout log (PW_API_LOG_FILE):
// mirror everything the in-process API prints into SERVE_LOG.
if (process.env.SERVE_LOG) {
  const fs = require('fs');
  const file = process.env.SERVE_LOG;
  fs.writeFileSync(file, '');
  const tee = (chunk: unknown) => { try { fs.appendFileSync(file, typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array)); } catch { /* ignore */ } };
  const out = process.stdout.write.bind(process.stdout);
  (process.stdout as any).write = (chunk: any, ...rest: any[]) => { tee(chunk); return out(chunk, ...rest); };
  const err = process.stderr.write.bind(process.stderr);
  (process.stderr as any).write = (chunk: any, ...rest: any[]) => { tee(chunk); return err(chunk, ...rest); };
  for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    const orig = (console as any)[m].bind(console);
    (console as any)[m] = (...args: unknown[]) => { tee(args.map(String).join(' ') + '\n'); orig(...args); };
  }
}

describe('serve current source', () => {
  let app: INestApplication;
  beforeAll(async () => {
    if (new URL(process.env.DATABASE_URL!).pathname.slice(1) !== 'via_marketplace_test_20261127') throw new Error('not the clone');
    const m = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = m.createNestApplication(); if (process.env.SERVE_LOG) app.useLogger(new ConsoleLogger()); app.setGlobalPrefix('api/v1'); app.enableCors({ origin: true, credentials: true });
    app.useGlobalFilters(new HttpExceptionFilter()); app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.listen(3222, '127.0.0.1');
  });
  afterAll(async () => { await app.close(); });
  it('runs the script', async () => {
    const out = await new Promise<string>((resolve, reject) => {
      const { execFile } = require('child_process');
      execFile('node', [process.env.SCRIPT!, ...(process.env.SCRIPT_ARGS ?? '').split(' ').filter(Boolean)],
        { maxBuffer: 64 * 1024 * 1024, timeout: 2400000, env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('JEST'))) }, (err: Error | null, stdout: string, stderr: string) => {
          process.stdout.write(stdout + stderr);
          if (err) reject(err); else resolve(stdout);
        });
    });
    expect(out).not.toContain('FATAL');
  });
});
void execFileSync;
