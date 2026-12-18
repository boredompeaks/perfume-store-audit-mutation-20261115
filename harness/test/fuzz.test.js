import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createFuzzCatalog, buildFuzzPlan, materializeFuzzCase, caseForOperation, routesFromCapabilities, FUZZ_OPERATIONS,
} from '../src/fuzz.js';

test('catalog covers every fuzz operation and class', () => {
  const catalog = createFuzzCatalog();
  const operations = new Set(catalog.map((entry) => entry.operation));
  for (const operation of FUZZ_OPERATIONS) assert.ok(operations.has(operation), `missing ${operation}`);
  const classes = new Set(catalog.map((entry) => entry.class));
  for (const name of ['malformed', 'content_type', 'boundary', 'injection', 'wrong_method', 'bad_auth']) {
    assert.ok(classes.has(name), `missing class ${name}`);
  }
  assert.ok(catalog.length >= 60);
});

test('bodies are bounded', () => {
  const catalog = createFuzzCatalog({ maxBodyBytes: 256 });
  for (const entry of catalog) {
    if (typeof entry.body === 'string') assert.ok(entry.body.length <= 256, `${entry.id} is ${entry.body.length} bytes`);
  }
});

test('never carries a valid credential', () => {
  const catalog = createFuzzCatalog();
  for (const entry of catalog) {
    for (const [name, value] of Object.entries(entry.headers || {})) {
      if (/authorization|cookie|api-key/i.test(name)) {
        assert.match(String(value), /invalid|none|null|expired|huge|!{3}|session=invalid|Bearer/i, `${entry.id} ${name}=${value}`);
      }
    }
  }
});

test('injection classes include SQLi, XSS, traversal, template, NoSQL and prototype pollution', () => {
  const catalog = createFuzzCatalog();
  const payloads = catalog.filter((entry) => entry.class === 'injection').map((entry) => entry.payload).join('\n');
  for (const needle of ["OR '1'='1", '<script>', '../../../../etc/passwd', '{{7*7}}', '$ne', '__proto__', '$(id)', '${7*7}']) {
    assert.ok(payloads.includes(needle), `missing ${needle}`);
  }
});

test('plan is deterministic for a seed and differs across seeds', () => {
  const first = buildFuzzPlan({ seed: 123 });
  const second = buildFuzzPlan({ seed: 123 });
  const other = buildFuzzPlan({ seed: 124 });
  assert.deepEqual(first.map((entry) => entry.id), second.map((entry) => entry.id));
  assert.notDeepEqual(first.map((entry) => entry.id), other.map((entry) => entry.id));
});

test('per-operation limit is respected', () => {
  const plan = buildFuzzPlan({ seed: 5, limits: { perOperation: 3 } });
  const counts = {};
  for (const entry of plan) counts[entry.operation] = (counts[entry.operation] || 0) + 1;
  for (const [operation, count] of Object.entries(counts)) assert.ok(count <= 3, `${operation}=${count}`);
});

test('materialized requests are well-formed and bounded', () => {
  const plan = buildFuzzPlan({ seed: 9 });
  const request = materializeFuzzCase(plan[0], { baseUrl: 'http://127.0.0.1:8080/' });
  assert.ok(request.url.startsWith('http://127.0.0.1:8080/'));
  assert.ok(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'TRACE', 'HEAD'].includes(request.method));
  assert.equal(request.expected.never2xx, true);
});

test('case selection per operation is deterministic', () => {
  const plan = buildFuzzPlan({ seed: 11 });
  const first = caseForOperation(plan, 'injectionClasses', 42);
  const second = caseForOperation(plan, 'injectionClasses', 42);
  assert.equal(first.id, second.id);
  assert.equal(first.operation, 'injectionClasses');
});

test('routes are extracted from capability manifests and filtered for side effects', () => {
  const routes = routesFromCapabilities({
    operations: {
      catalogList: { status: 'supported', route: 'GET /store/products' },
      checkout: { status: 'supported', routes: ['POST /store/carts/{id}/complete', 'GET /store/carts/{id}'] },
      adminMutate: { status: 'supported', route: 'POST /admin/payments/{id}/capture' },
    },
  });
  const paths = routes.map((route) => `${route.method} ${route.path}`);
  assert.ok(paths.includes('GET /store/products'));
  assert.ok(paths.includes('GET /store/carts/1'));
  const capture = routes.find((route) => route.path.includes('capture'));
  assert.equal(capture.safe, false);
});
