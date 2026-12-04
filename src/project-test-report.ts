import { SaxesParser } from 'saxes';

const MAX_DETAIL_LENGTH = 2000;
const MAX_DETAILS = 40;
const MAX_DETAILS_LENGTH = 20_000;

interface TestFailure {
  suite: string;
  name: string | null;
  kind: 'failure' | 'error';
  message: string;
  details: string;
}

function invalidReport(message: string): never {
  throw new Error(message);
}

export function parseProjectTestReport(xml: string) {
  const counts = { tests: 0, passed: 0, failed: 0, errors: 0, skipped: 0, risky: 0 };
  const failures: TestFailure[] = [];
  let failuresTruncated = false;
  let detailLength = 0;
  let declaredTests: number | undefined;
  let declaredProblems = false;
  let suite = '';
  let test: { name: string; status: string | undefined; failed: boolean; errored: boolean; skipped: boolean } | undefined;
  let detail: TestFailure | undefined;
  const stack: string[] = [];
  const parser = new SaxesParser();

  parser.on('doctype', () => invalidReport('JUnit reports must not contain a DOCTYPE.'));
  parser.on('opentag', ({ name, attributes }) => {
    const parent = stack.at(-1);
    if (stack.length === 64) invalidReport('JUnit report has too many nested elements.');
    if (!parent) {
      if (name !== 'testsuites' && name !== 'testsuite') invalidReport('Expected a JUnit testsuites or testsuite root.');
      if (attributes.tests !== undefined) {
        declaredTests = Number(attributes.tests);
        if (!/^\d+$/.test(attributes.tests) || !Number.isSafeInteger(declaredTests)) {
          invalidReport('JUnit report contains an invalid test count.');
        }
      }
    }
    stack.push(name);
    if (name === 'testsuite') {
      if (parent && parent !== 'testsuites') invalidReport('JUnit testsuite is in an unexpected location.');
      suite = attributes.name || '';
    }
    if (name === 'testsuites' || name === 'testsuite') {
      declaredProblems ||= Number(attributes.errors) > 0 || Number(attributes.failures) > 0;
    }
    if (name === 'testcase') {
      if (parent !== 'testsuite' || test || !attributes.name) invalidReport('JUnit report contains an invalid testcase.');
      test = { name: attributes.name, status: attributes.status, failed: false, errored: false, skipped: false };
    }
    if (parent === 'testcase' && name === 'skipped' && test) test.skipped = true;
    if ((parent === 'testcase' || parent === 'testsuite') && (name === 'failure' || name === 'error')) {
      if (test) {
        test.failed ||= name === 'failure';
        test.errored ||= name === 'error';
      }
      detail = { suite, name: test?.name ?? null, kind: name, message: attributes.message || '', details: '' };
    }
  });

  function takeDetails(value: string) {
    if (!detail) return;
    const remaining = MAX_DETAIL_LENGTH - detail.details.length;
    if (value.length > remaining) failuresTruncated = true;
    detail.details += value.slice(0, remaining);
  }
  parser.on('text', takeDetails);
  parser.on('cdata', takeDetails);
  parser.on('closetag', ({ name }) => {
    stack.pop();
    if (detail && detail.kind === name && (stack.at(-1) === 'testcase' || stack.at(-1) === 'testsuite')) {
      const { suite, name: testName, kind, message, details } = detail;
      const record = {
        suite: suite.slice(0, MAX_DETAIL_LENGTH),
        name: testName?.slice(0, MAX_DETAIL_LENGTH) ?? null,
        kind,
        message: message.slice(0, MAX_DETAIL_LENGTH),
        details: details.trim(),
      };
      const length = record.suite.length + (record.name?.length ?? 0) + record.message.length + record.details.length;
      if (failures.length < MAX_DETAILS && detailLength + length <= MAX_DETAILS_LENGTH) {
        failures.push(record);
        detailLength += length;
      } else {
        failuresTruncated = true;
      }
      if ([suite, testName || '', message].some(value => value.length > MAX_DETAIL_LENGTH)) failuresTruncated = true;
      detail = undefined;
    }
    if (name === 'testcase' && test) {
      counts.tests++;
      if (test.errored || test.status === 'error') counts.errors++;
      else if (test.failed || test.status === 'fail') counts.failed++;
      else if (test.skipped || ['pending', 'skipped', 'not run'].includes(test.status || '')) counts.skipped++;
      else if (test.status === 'no asserts') counts.risky++;
      else counts.passed++;
      test = undefined;
    }
    if (name === 'testsuite') suite = '';
  });
  parser.write(xml).close();
  if (declaredTests !== undefined && declaredTests !== counts.tests) invalidReport('JUnit test count does not match its testcases.');
  if (declaredTests === undefined && counts.tests === 0) invalidReport('JUnit report contains neither a test count nor testcases.');
  if (declaredProblems && !(counts.failed || counts.errors || failures.length || failuresTruncated)) {
    invalidReport('JUnit report declares failures or errors without corresponding results.');
  }

  return { counts, failures, failuresTruncated };
}
