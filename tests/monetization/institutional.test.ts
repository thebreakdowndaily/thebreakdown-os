(process.env as Record<string, string>).NODE_ENV = 'test';

import { CORE_EVENTS, ALLOWED_PARAMS } from '../../lib/analytics/capture';
import { GET, POST } from '../../app/api/institution/licenses/route';
import { createApiKey } from '../../features/auth/api-keys/service';

function assert(condition: boolean, message: string) {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
  console.log(`  PASS: ${message}`);
}

async function runTests() {
  let passed = 0;
  let failed = 0;

  async function runTest(name: string, testFn: () => void | Promise<void>) {
    try {
      await testFn();
      passed++;
    } catch (e) {
      console.error(`  FAIL: ${name}`, e);
      failed++;
    }
  }

  const { raw_key: readerKey } = await createApiKey({ name: 'Inst Reader Test', role: 'reader' });
  const { raw_key: ownerKey } = await createApiKey({ name: 'Inst Owner Test', role: 'owner' });

  await runTest('citation_exported in CORE_EVENTS', () => {
    assert(CORE_EVENTS.includes('citation_exported' as any), 'citation_exported is in CORE_EVENTS');
    assert(ALLOWED_PARAMS['citation_exported'] !== undefined, 'citation_exported params defined');
    assert(ALLOWED_PARAMS['citation_exported'].includes('format'), 'has format');
    assert(ALLOWED_PARAMS['citation_exported'].includes('story_slug'), 'has story_slug');
  });

  await runTest('license_seat_invited in CORE_EVENTS', () => {
    assert(CORE_EVENTS.includes('license_seat_invited' as any), 'license_seat_invited is in CORE_EVENTS');
    assert(ALLOWED_PARAMS['license_seat_invited'] !== undefined, 'license_seat_invited params defined');
    assert(ALLOWED_PARAMS['license_seat_invited'].includes('role'), 'has role');
  });

  await runTest('GET rejects unauthenticated request even with spoofed institutional cookies (401)', async () => {
    const req = new Request('http://localhost/api/institution/licenses', {
      headers: { cookie: 'tb_supporter=true; tb_plan_type=institutional' },
    });
    const res = await GET(req);
    assert(res.status === 401, `expected 401, got ${res.status}`);
  });

  await runTest('POST rejects unauthenticated request even with spoofed institutional cookies (401)', async () => {
    const req = new Request('http://localhost/api/institution/licenses', {
      method: 'POST',
      headers: {
        cookie: 'tb_supporter=true; tb_plan_type=institutional',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ email: 'test@example.com', role: 'editor' }),
    });
    const res = await POST(req);
    assert(res.status === 401, `expected 401, got ${res.status}`);
  });

  await runTest('GET and POST reject reader API key even with institutional cookies (403)', async () => {
    const getRes = await GET(
      new Request('http://localhost/api/institution/licenses', {
        headers: {
          'x-api-key': readerKey,
          cookie: 'tb_supporter=true; tb_plan_type=institutional',
        },
      }),
    );
    assert(getRes.status === 403, `expected GET 403, got ${getRes.status}`);

    const postRes = await POST(
      new Request('http://localhost/api/institution/licenses', {
        method: 'POST',
        headers: {
          'x-api-key': readerKey,
          cookie: 'tb_supporter=true; tb_plan_type=institutional',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ email: 'test@example.com', role: 'editor' }),
      }),
    );
    assert(postRes.status === 403, `expected POST 403, got ${postRes.status}`);
  });

  await runTest('POST validates email syntax and role allowlist for authorized owner key', async () => {
    const badEmailRes = await POST(
      new Request('http://localhost/api/institution/licenses', {
        method: 'POST',
        headers: { 'x-api-key': ownerKey, 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'invalid-email', role: 'reader' }),
      }),
    );
    assert(badEmailRes.status === 400, 'invalid email returns 400');

    const badRoleRes = await POST(
      new Request('http://localhost/api/institution/licenses', {
        method: 'POST',
        headers: { 'x-api-key': ownerKey, 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'valid@example.com', role: 'owner' }),
      }),
    );
    assert(badRoleRes.status === 400, 'disallowed owner seat role returns 400');
  });

  await runTest('POST and GET allow authorized owner key without spoofed cookies', async () => {
    const postRes = await POST(
      new Request('http://localhost/api/institution/licenses', {
        method: 'POST',
        headers: { 'x-api-key': ownerKey, 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'valid@example.com', role: 'editor' }),
      }),
    );
    assert(postRes.status === 200, `expected 200, got ${postRes.status}`);
    const data = await postRes.json();
    assert(data.success === true, 'success is true');
    assert(data.email === 'valid@example.com', 'email matches');

    const getRes = await GET(
      new Request('http://localhost/api/institution/licenses', {
        headers: { 'x-api-key': ownerKey },
      }),
    );
    assert(getRes.status === 200, `expected GET 200, got ${getRes.status}`);
    const getData = await getRes.json();
    assert(getData.admin === 'api_key:Inst Owner Test', 'admin reflects authenticated principal');
  });

  console.log(`\nInstitutional B2B Tests: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
