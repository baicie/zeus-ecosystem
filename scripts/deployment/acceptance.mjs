/**
 * Independent deployment acceptance. The RC readiness validators only check
 * that an evidence document contains HTTPS URLs; this command performs real
 * HTTP and browser checks against each deployed product, verifies the served
 * build-info against a CI-generated provenance record and binds the result to
 * the source commits. It never publishes, tags or deploys anything.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { computeArtifactDigest, verifyDeployedBuildInfo, verifyProvenance, } from './build-info.mjs';
import { isLoopbackAddress, isLoopbackHostname as isLoopbackHost, isPrivateAddress, } from './network-policy.mjs';
/*
 * The cookie names are a deployment contract, not an implementation detail.
 *
 * They were imported from `examples/admin/server/auth` until that app was
 * removed. Restating them here is deliberate: the names are what an external
 * acceptance run looks for on the wire, so the assertion should name them
 * directly rather than inherit them from an application this repository no
 * longer ships. `apps/admin/server/auth.ts` in `zeus-ecosystem` uses the same
 * two strings.
 */
const CSRF_COOKIE = 'zeus_admin_csrf';
const SESSION_COOKIE = 'zeus_admin_session';
export { isPrivateAddress } from './network-policy.mjs';
export const DEPLOYMENT_MANIFEST_SCHEMA = 'zeus.deployment-manifest/v2';
export const DEPLOYMENT_ACCEPTANCE_SCHEMA = 'zeus.deployment-acceptance/v1';
export const APPROVED_DEPLOYMENT_PORTS = ['443', '8443'];
export const DEPLOYMENT_PRODUCTS = [
    'webc-studio',
    'native-lab',
    'admin',
    'ai-workbench',
];
/**
 * Playwright is loaded when a product is actually driven, not when this
 * module is imported.
 *
 * The module is mostly pure logic — manifest validation, redirect policy,
 * build-info verification — and all of it is worth testing in an environment
 * with no dependencies installed. A top-level import of `@playwright/test`
 * made every consumer of those pure functions require a browser toolchain,
 * which is how the migrated tests failed in this repository's dependency-free
 * policy job with `ERR_MODULE_NOT_FOUND`.
 *
 * Lazy is also more honest about what the dependency is for: the browser only
 * exists once an acceptance run starts driving one.
 */
let engineTypes;
async function loadEngineTypes() {
    if (engineTypes === undefined) {
        const playwright = await import('@playwright/test');
        engineTypes = {
            chromium: playwright.chromium,
            firefox: playwright.firefox,
            webkit: playwright.webkit,
        };
    }
    return engineTypes;
}
const MAX_REDIRECTS = 5;
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const HOP_TIMEOUT_MS = 15_000;
export function validateDeploymentManifest(value, coreCommit, uiCommit, mode, options = {}) {
    const errors = [];
    if (!isRecord(value))
        return { errors: ['manifest must be an object'] };
    if (value.schema !== DEPLOYMENT_MANIFEST_SCHEMA) {
        errors.push(`schema must be ${DEPLOYMENT_MANIFEST_SCHEMA}`);
    }
    if (!isCommit(value.coreCommit)) {
        errors.push('coreCommit must be a full 40-character commit');
    }
    else if (value.coreCommit !== coreCommit) {
        errors.push(`coreCommit ${value.coreCommit} does not match ${coreCommit}`);
    }
    if (!isCommit(value.uiCommit)) {
        errors.push('uiCommit must be a full 40-character commit');
    }
    else if (value.uiCommit !== uiCommit) {
        errors.push(`uiCommit ${value.uiCommit} does not match ${uiCommit}`);
    }
    const allowedHosts = Array.isArray(value.allowedHosts)
        ? value.allowedHosts.filter((item) => typeof item === 'string')
        : [];
    if (mode === 'online') {
        if (allowedHosts.length === 0) {
            errors.push('allowedHosts must list the deployment domain names');
        }
        for (const host of allowedHosts) {
            if (!/^[a-z0-9.-]+$/i.test(host) || net.isIP(host) !== 0) {
                errors.push(`allowedHosts entry ${host} must be a DNS name`);
            }
        }
    }
    const configuredPorts = Array.isArray(value.allowedPorts)
        ? value.allowedPorts.filter((item) => typeof item === 'string')
        : [];
    const allowedPorts = configuredPorts.length > 0 ? configuredPorts : ['443'];
    if (mode === 'online') {
        for (const port of allowedPorts) {
            if (!APPROVED_DEPLOYMENT_PORTS.includes(port)) {
                errors.push(`allowedPorts entry ${port} is not an approved HTTPS port`);
            }
        }
    }
    const sandboxUrl = typeof value.sandboxUrl === 'string' ? value.sandboxUrl : undefined;
    if (mode === 'online' && sandboxUrl === undefined) {
        errors.push('online manifest must include sandboxUrl');
    }
    if (sandboxUrl !== undefined &&
        !isAllowedDeploymentUrl(sandboxUrl, mode, allowedHosts, allowedPorts)) {
        errors.push('sandboxUrl must follow the deployment URL policy');
    }
    if (!Array.isArray(value.products)) {
        errors.push('products must be an array');
        return { errors };
    }
    const products = [];
    const seen = new Set();
    for (const [index, entry] of value.products.entries()) {
        if (!isRecord(entry)) {
            errors.push(`products[${index}] must be an object`);
            continue;
        }
        const product = entry.product;
        if (typeof product !== 'string' ||
            !DEPLOYMENT_PRODUCTS.includes(product)) {
            errors.push(`products[${index}].product is not a required product`);
            continue;
        }
        if (seen.has(product)) {
            errors.push(`products contains duplicate ${product}`);
            continue;
        }
        seen.add(product);
        const productId = product;
        if (typeof entry.url !== 'string' ||
            !isAllowedDeploymentUrl(entry.url, mode, allowedHosts, allowedPorts)) {
            errors.push(`products[${index}].url must be an ${mode === 'online' ? 'allowlisted HTTPS' : 'loopback'} URL without credentials`);
        }
        if (sandboxUrl !== undefined &&
            (productId === 'webc-studio' || productId === 'native-lab') &&
            typeof entry.url === 'string' &&
            isAllowedDeploymentUrl(entry.url, mode, allowedHosts, allowedPorts) &&
            new URL(entry.url).origin === new URL(sandboxUrl).origin) {
            errors.push(`${productId} must not share the sandbox origin`);
        }
        if (typeof entry.repository !== 'string' || !entry.repository.trim()) {
            errors.push(`products[${index}].repository must be a non-empty string`);
        }
        if (!isCommit(entry.commit)) {
            errors.push(`products[${index}].commit must be a full commit`);
        }
        else if (entry.commit !== expectedCommitFor(productId, coreCommit, uiCommit)) {
            errors.push(`products[${index}].commit ${entry.commit} does not match the ${productId === 'ai-workbench' ? 'UI' : 'Core'} source`);
        }
        if (!isDigest(entry.artifactDigest)) {
            errors.push(`products[${index}].artifactDigest must be sha256:<64 hex>`);
        }
        if (entry.imageDigest !== undefined && !isDigest(entry.imageDigest)) {
            errors.push(`products[${index}].imageDigest must be sha256:<64 hex>`);
        }
        if (entry.healthUrl !== undefined &&
            (typeof entry.healthUrl !== 'string' ||
                !isAllowedDeploymentUrl(entry.healthUrl, mode, allowedHosts, allowedPorts))) {
            errors.push(`products[${index}].healthUrl must follow the deployment URL policy`);
        }
        if (typeof entry.url === 'string' &&
            isAllowedDeploymentUrl(entry.url, mode, allowedHosts, allowedPorts) &&
            typeof entry.repository === 'string' &&
            isCommit(entry.commit) &&
            isDigest(entry.artifactDigest)) {
            products.push({
                product: productId,
                url: entry.url,
                commit: entry.commit,
                repository: entry.repository,
                artifactDigest: entry.artifactDigest,
                ...(typeof entry.imageDigest === 'string'
                    ? { imageDigest: entry.imageDigest }
                    : {}),
                ...(typeof entry.healthUrl === 'string'
                    ? { healthUrl: entry.healthUrl }
                    : {}),
            });
        }
    }
    /*
     * ## The manifest names the products this deployment runs
     *
     * It required all four and exactly four. A unit-scoped deployment runs one
     * of them — the Playground unit runs the two manifest products its single
     * image serves — and naming four would mean claiming to accept a stack that
     * is not there.
     *
     * `expectedProducts`, when the caller supplies it, is the set that must be
     * covered. Absent means the full stack, which is what a local simulation
     * and a full-stack deployment both are.
     *
     * An unknown product is still refused, and a duplicate is still refused:
     * the check is about the set being complete for *this* deployment, not
     * about accepting anything a manifest happens to name.
     */
    const required = Array.isArray(options?.expectedProducts) && options.expectedProducts.length > 0
        ? DEPLOYMENT_PRODUCTS.filter(product => options.expectedProducts.includes(product))
        : DEPLOYMENT_PRODUCTS;
    for (const product of required) {
        if (!seen.has(product))
            errors.push(`products is missing ${product}`);
    }
    if (value.products.length !== required.length) {
        errors.push(`products must contain exactly ${required.length} entries for this deployment`);
    }
    const provenance = typeof value.provenance === 'string' ? value.provenance : undefined;
    return errors.length === 0
        ? {
            manifest: {
                schema: DEPLOYMENT_MANIFEST_SCHEMA,
                coreCommit,
                uiCommit,
                allowedHosts,
                allowedPorts,
                ...(sandboxUrl === undefined ? {} : { sandboxUrl }),
                provenance,
                products,
            },
            errors,
        }
        : { errors };
}
export function isAllowedDeploymentUrl(value, mode, allowedHosts = [], allowedPorts = ['443']) {
    try {
        const url = new URL(value);
        if (url.username.length > 0 || url.password.length > 0)
            return false;
        if (mode === 'online') {
            if (url.protocol !== 'https:')
                return false;
            if (!allowedPorts.includes(url.port || '443'))
                return false;
            const host = url.hostname.toLowerCase();
            if (net.isIP(host.replace(/^\[|\]$/g, '')) !== 0)
                return false;
            return allowedHosts.includes(host);
        }
        if (url.protocol !== 'http:' && url.protocol !== 'https:')
            return false;
        return isLoopbackHost(url.hostname);
    }
    catch {
        return false;
    }
}
/**
 * The verdict, from what each product reported.
 *
 * ## The expected count is the deployment's, not the stack's
 *
 * This compared `results.length` against the four products a full stack runs.
 * A unit deployment runs one or two, so the Playground's two `ONLINE_PASS`
 * results were counted as an incomplete set and the whole acceptance came back
 * `NOT_ACCEPTED` — with `blockers: []`, because nothing had failed. The report
 * said the products passed and the decision said they had not.
 *
 * `expected` is what this deployment declared it runs. Absent keeps the
 * full-stack behaviour, which is what a local simulation is.
 */
export function decideAcceptance(mode, results, expected) {
    if (results.some(result => result.status === 'FAIL')) {
        return 'NOT_ACCEPTED';
    }
    if (results.some(result => result.status === 'BLOCKED'))
        return 'BLOCKED';
    const required = Array.isArray(expected) && expected.length > 0
        ? DEPLOYMENT_PRODUCTS.filter(product => expected.includes(product))
        : DEPLOYMENT_PRODUCTS;
    const passed = results.length === required.length &&
        results.every(result => result.status !== 'NOT_RUN');
    if (!passed)
        return 'NOT_ACCEPTED';
    return mode === 'online' ? 'ONLINE_ACCEPTED' : 'LOCAL_VALIDATED';
}
export async function runDeploymentAcceptance(options) {
    const checkedAt = options.checkedAt ?? new Date().toISOString();
    const raw = readJsonFile(options.manifestFile);
    if (raw === undefined) {
        return {
            schema: DEPLOYMENT_ACCEPTANCE_SCHEMA,
            mode: options.mode,
            coreCommit: options.coreCommit,
            uiCommit: options.uiCommit,
            checkedAt,
            decision: 'NOT_RUN',
            products: [],
            blockers: [`deployment manifest missing: ${options.manifestFile}`],
        };
    }
    /*
     * The products this deployment runs. Absent means the full stack, which is
     * what a local simulation accepts.
     */
    const validation = validateDeploymentManifest(raw, options.coreCommit, options.uiCommit, options.mode, {
        expectedProducts: options.manifestProducts,
    });
    if (!validation.manifest) {
        return {
            schema: DEPLOYMENT_ACCEPTANCE_SCHEMA,
            mode: options.mode,
            coreCommit: options.coreCommit,
            uiCommit: options.uiCommit,
            checkedAt,
            decision: 'NOT_ACCEPTED',
            products: [],
            blockers: validation.errors,
        };
    }
    const manifest = validation.manifest;
    const provenanceFile = options.provenanceFile ??
        (manifest.provenance
            ? path.resolve(path.dirname(options.manifestFile), manifest.provenance)
            : undefined);
    const provenance = readProvenance(provenanceFile, manifest, options.mode);
    if (provenance.errors.length > 0) {
        return {
            schema: DEPLOYMENT_ACCEPTANCE_SCHEMA,
            mode: options.mode,
            coreCommit: options.coreCommit,
            uiCommit: options.uiCommit,
            checkedAt,
            decision: 'NOT_ACCEPTED',
            products: [],
            blockers: provenance.errors,
        };
    }
    const results = [];
    for (const entry of manifest.products) {
        results.push(await checkProduct(entry, manifest, provenance.record, {
            mode: options.mode,
            engines: options.engines,
            writeMode: options.writeMode ?? 'none',
            tenant: options.tenant,
            checkedAt,
            manifest,
        }));
    }
    const decision = decideAcceptance(options.mode, results, options.manifestProducts);
    const blockers = results
        .filter(result => result.status === 'FAIL' ||
        result.status === 'BLOCKED' ||
        result.status === 'NOT_RUN')
        .map(result => `${result.product}: ${result.error ?? result.status}`);
    return {
        schema: DEPLOYMENT_ACCEPTANCE_SCHEMA,
        mode: options.mode,
        coreCommit: options.coreCommit,
        uiCommit: options.uiCommit,
        checkedAt,
        decision,
        products: results,
        blockers,
    };
}
async function checkProduct(entry, manifest, provenance, context) {
    const evidence = [];
    try {
        const response = await fetchChecked(entry.url, context.mode, manifest);
        evidence.push(`HTTP ${response.status} ${response.contentType || '<no content-type>'}`);
        if (response.status !== 200) {
            throw new Error(`HTTP ${response.status} for ${entry.url}`);
        }
        if (!response.contentType.includes('text/html')) {
            throw new Error(`expected text/html, received ${response.contentType || '<none>'}`);
        }
        if (!/id=("|')(app|root)\1/.test(response.body)) {
            throw new Error('response is missing an application mount point');
        }
        if (context.mode === 'online') {
            const hsts = response.headers['strict-transport-security'];
            const nosniff = response.headers['x-content-type-options'];
            if (!hsts)
                throw new Error('missing Strict-Transport-Security header');
            if (nosniff !== 'nosniff')
                throw new Error('missing nosniff header');
            evidence.push('HSTS + nosniff present');
        }
        const buildInfoUrl = new URL('/build-info.json', response.finalUrl).href;
        const buildInfoResponse = await fetchChecked(buildInfoUrl, context.mode, manifest);
        const buildInfo = parseJson(buildInfoResponse.body, 'build-info');
        const buildInfoErrors = verifyDeployedBuildInfo(buildInfo, {
            products: [entry.product],
            coreCommit: manifest.coreCommit,
            uiCommit: manifest.uiCommit,
            artifactDigest: entry.artifactDigest,
            ...(entry.imageDigest ? { imageDigest: entry.imageDigest } : {}),
        });
        if (buildInfoErrors.length > 0) {
            throw new Error(`build provenance mismatch: ${buildInfoErrors.join('; ')}`);
        }
        await verifyServedArtifact(buildInfo, buildInfoUrl, context.mode, manifest);
        evidence.push(`build-info ${entry.artifactDigest} and served files verified`);
        if (provenance) {
            const record = provenance.products.find(product => product.product === entry.product);
            if (!record)
                throw new Error('provenance record is missing this product');
            if (record.artifactDigest !== entry.artifactDigest) {
                throw new Error('provenance artifactDigest does not match the manifest');
            }
            if (entry.imageDigest && record.imageDigest !== entry.imageDigest) {
                throw new Error('provenance imageDigest does not match the manifest');
            }
            evidence.push(`CI provenance run ${provenance.runId} (${provenance.runUrl})${record.imageDigest ? ` image ${record.imageDigest}` : ''}`);
        }
        if (entry.product === 'webc-studio' || entry.product === 'native-lab') {
            const sandboxUrl = manifest.sandboxUrl ?? new URL('/sandbox.html', response.finalUrl).href;
            const sandbox = await fetchChecked(sandboxUrl, context.mode, manifest);
            if (!sandbox.body.includes("default-src 'none'")) {
                throw new Error('sandbox.html is missing its restrictive CSP');
            }
            const sandboxHeaders = sandbox.headers;
            const sandboxCsp = String(sandboxHeaders['content-security-policy'] ?? '');
            if (manifest.sandboxUrl !== undefined) {
                if (!/\bsandbox\b/.test(sandboxCsp)) {
                    throw new Error('sandbox response is missing a CSP sandbox directive');
                }
                // The image emits `sandbox allow-scripts`; production ingress adds the
                // host-specific frame-ancestors directive. Local integration has no
                // ingress, so only the online check can require it.
                if (context.mode === 'online') {
                    const hostOrigin = new URL(response.finalUrl).origin;
                    if (!sandboxCsp.includes(`frame-ancestors ${hostOrigin}`)) {
                        throw new Error('sandbox CSP frame-ancestors does not allow the playground host');
                    }
                }
            }
            evidence.push('sandbox CSP default-src none');
        }
        if (requiresWrite(entry.product) && context.mode === 'online') {
            if (context.writeMode !== 'isolated' || !context.tenant) {
                return blocked(entry, 'online write smoke requires --write-mode isolated and --tenant', evidence);
            }
            if (entry.product === 'ai-workbench' &&
                process.env.ZEUS_ACCEPTANCE_AI_REPLAY !== 'true') {
                return blocked(entry, 'AI write smoke requires ZEUS_ACCEPTANCE_AI_REPLAY=true', evidence);
            }
        }
        const browsers = [];
        const hostRules = context.mode === 'online'
            ? await buildHostResolverRules(manifest.allowedHosts)
            : undefined;
        const engines = await loadEngineTypes();
        for (const engineName of context.engines.length > 0
            ? context.engines
            : ['chromium']) {
            const engine = engines[engineName];
            if (!engine)
                throw new Error(`unknown browser engine: ${engineName}`);
            const browser = await launchEngine(engine, engineName, hostRules);
            try {
                const page = await browser.newPage({
                    viewport: { width: 1365, height: 900 },
                });
                const pageErrors = [];
                const failedResponses = [];
                const blockedRequests = [];
                page.on('pageerror', error => pageErrors.push(error.message));
                page.on('response', response => {
                    const status = response.status();
                    const url = response.url();
                    const expectedAdminProbe = entry.product === 'admin' &&
                        status === 401 &&
                        url.includes('/api/auth/session');
                    const expectedAdminCsrfProbe = entry.product === 'admin' &&
                        status === 403 &&
                        url.includes('/api/settings');
                    /*
                     * The AI unit's expected probe is gone with the Host.
                     *
                     * It used to tolerate a 403 on `/ai-host/commands` — the
                     * public-replay write probe. Nothing requests that path
                     * now, and a tolerance for a request that cannot happen is
                     * a tolerance that hides the day it starts.
                     */
                    if (status >= 400 &&
                        !url.endsWith('/favicon.ico') &&
                        !expectedAdminProbe &&
                        !expectedAdminCsrfProbe) {
                        failedResponses.push(`${status} ${url}`);
                    }
                });
                await page.route('**/*', async (route) => {
                    try {
                        validateBrowserUrl(new URL(route.request().url()), context.mode, manifest);
                        await route.continue();
                    }
                    catch {
                        blockedRequests.push(route.request().url());
                        await route.abort('blockedbyclient');
                    }
                });
                await page.goto(entry.url, {
                    waitUntil: 'domcontentloaded',
                    timeout: 45_000,
                });
                validateBrowserUrl(new URL(page.url()), context.mode, manifest);
                await runProductSmoke(page, entry, context);
                await assertSandboxIsolation(page, entry.product, context.mode);
                if (pageErrors.length > 0) {
                    throw new Error(`page errors: ${pageErrors.join('; ')}`);
                }
                if (failedResponses.length > 0) {
                    throw new Error(`failed responses: ${failedResponses.join('; ')}`);
                }
                if (blockedRequests.length > 0) {
                    throw new Error(`blocked requests: ${blockedRequests.join('; ')}`);
                }
                browsers.push(engineName);
            }
            finally {
                await browser.close();
            }
        }
        evidence.push(`${browsers.join(', ')} browser smoke passed`);
        return {
            product: entry.product,
            url: entry.url,
            commit: entry.commit,
            repository: entry.repository,
            status: context.mode === 'online' ? 'ONLINE_PASS' : 'LOCAL_VALIDATED',
            httpStatus: response.status,
            browser: browsers.join(','),
            artifactDigest: entry.artifactDigest,
            ...(entry.imageDigest ? { imageDigest: entry.imageDigest } : {}),
            ...(provenance
                ? {
                    provenanceRunId: provenance.runId,
                    provenanceRunUrl: provenance.runUrl,
                }
                : {}),
            evidence,
        };
    }
    catch (error) {
        return {
            product: entry.product,
            url: entry.url,
            commit: entry.commit,
            repository: entry.repository,
            status: 'FAIL',
            evidence,
            error: error instanceof Error ? error.message : String(error),
        };
    }
}
/**
 * Re-hashes the deployed files listed in build-info and recomputes the
 * artifact digest. A copied build-info.json over modified assets therefore
 * cannot pass acceptance.
 */
async function verifyServedArtifact(buildInfo, buildInfoUrl, mode, manifest) {
    if (!isRecord(buildInfo) || !Array.isArray(buildInfo.files)) {
        throw new Error('build-info is missing its file manifest');
    }
    if (buildInfo.files.length === 0 || buildInfo.files.length > 500) {
        throw new Error('build-info file manifest is empty or too large');
    }
    const files = [];
    let totalBytes = 0;
    for (const [index, entry] of buildInfo.files.entries()) {
        if (!isRecord(entry)) {
            throw new Error(`build-info files[${index}] is not an object`);
        }
        const filePath = entry.path;
        const sha256 = entry.sha256;
        const bytes = entry.bytes;
        if (typeof filePath !== 'string' ||
            filePath.length === 0 ||
            filePath.startsWith('/') ||
            filePath.split('/').includes('..') ||
            filePath.includes('\\') ||
            filePath === 'build-info.json') {
            throw new Error(`build-info files[${index}] has an unsafe path`);
        }
        if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(sha256)) {
            throw new Error(`build-info files[${index}] has an invalid sha256`);
        }
        if (typeof bytes !== 'number' ||
            !Number.isInteger(bytes) ||
            bytes < 0 ||
            bytes > MAX_BODY_BYTES) {
            throw new Error(`build-info files[${index}] has an invalid size`);
        }
        totalBytes += bytes;
        if (totalBytes > 128 * 1024 * 1024) {
            throw new Error('build-info file manifest exceeds the size limit');
        }
        const fileUrl = new URL(filePath.split('/').map(encodeURIComponent).join('/'), buildInfoUrl).href;
        const response = await fetchChecked(fileUrl, mode, manifest);
        if (response.status !== 200) {
            throw new Error(`served file ${filePath} returned ${response.status}`);
        }
        if (response.bytes.byteLength !== bytes) {
            throw new Error(`served file ${filePath} has the wrong byte length`);
        }
        const actual = createHash('sha256').update(response.bytes).digest('hex');
        if (actual !== sha256) {
            throw new Error(`served file ${filePath} does not match its sha256`);
        }
        files.push({ path: filePath, sha256, bytes });
    }
    files.sort((left, right) => left.path.localeCompare(right.path));
    const digest = computeArtifactDigest(files);
    if (digest !== buildInfo.artifactDigest) {
        throw new Error('served files do not reproduce the build-info digest');
    }
}
function requiresWrite(product) {
    return product === 'admin' || product === 'ai-workbench';
}
function blocked(entry, reason, evidence) {
    return {
        product: entry.product,
        url: entry.url,
        commit: entry.commit,
        repository: entry.repository,
        status: 'BLOCKED',
        evidence,
        error: reason,
    };
}
async function runProductSmoke(page, entry, context) {
    const product = entry.product;
    if (product === 'webc-studio') {
        const compile = page.getByTestId('compile');
        await compile.waitFor({ state: 'visible', timeout: 60_000 });
        await compile.click();
        await page.waitForFunction(() => document
            .querySelector('[data-testid="webc-manifest"]')
            ?.textContent?.includes('z-counter') === true, undefined, { timeout: 60_000 });
        return;
    }
    if (product === 'native-lab') {
        const compile = page.getByTestId('compile');
        await compile.waitFor({ state: 'visible', timeout: 60_000 });
        await compile.click();
        await page.waitForFunction(() => document
            .querySelector('[data-testid="preview-status"]')
            ?.textContent?.includes('Preview ready') === true, undefined, { timeout: 60_000 });
        return;
    }
    if (product === 'admin') {
        const email = process.env.ZEUS_ACCEPTANCE_ADMIN_EMAIL?.trim();
        const password = process.env.ZEUS_ACCEPTANCE_ADMIN_PASSWORD?.trim();
        if (!email || !password) {
            throw new Error('ZEUS_ACCEPTANCE_ADMIN_EMAIL and ZEUS_ACCEPTANCE_ADMIN_PASSWORD are required');
        }
        await page.goto(new URL('/admin/users', page.url()).href, {
            waitUntil: 'domcontentloaded',
            timeout: 30_000,
        })
        /*
         * ## The labels are found by their input, not their words
         *
         * This waited for `getByLabel('邮箱')` and `getByLabel('密码')`. The
         * Admin renders in the browser's language, and Playwright's default is
         * en-US — so the deployed page showed "Email" and "Password", the
         * locator waited thirty seconds for a label nobody rendered, and the
         * acceptance reported the login form as broken on a page that was
         * working.
         *
         * The inputs are what the form is: an email field and a password field,
         * in every locale. Selecting by type rather than by text keeps the
         * check about the product instead of about which translation the
         * browser asked for.
         */
        const emailInput = page.locator('input[type="email"], input[name="email"]').first();
        const passwordInput = page.locator('input[type="password"], input[name="password"]').first();
        await emailInput.fill(email);
        await passwordInput.fill(password);
        await page.locator('form button[type="submit"], button[type="submit"]').first().click();
        await page
            .getByTestId('users-page')
            .waitFor({ state: 'visible', timeout: 30_000 });
        const visibleCookies = await page.evaluate(() => document.cookie);
        if (visibleCookies.includes(SESSION_COOKIE)) {
            throw new Error('the session cookie must be HttpOnly');
        }
        const cookies = await page.context().cookies();
        const sessionCookie = cookies.find(cookie => cookie.name === SESSION_COOKIE);
        const csrfCookie = cookies.find(cookie => cookie.name === CSRF_COOKIE);
        if (!sessionCookie || !csrfCookie) {
            throw new Error('login did not issue both Admin cookies');
        }
        if (!sessionCookie.httpOnly) {
            throw new Error('the session cookie must be HttpOnly');
        }
        if (sessionCookie.sameSite !== 'Lax' || csrfCookie.sameSite !== 'Lax') {
            throw new Error('Admin cookies must use SameSite=Lax');
        }
        if (context.mode === 'online' && !sessionCookie.secure) {
            throw new Error('the session cookie must be Secure online');
        }
        const origin = new URL(page.url()).origin;
        const session = await page.request.get(`${origin}/api/auth/session`);
        if (session.status() !== 200) {
            throw new Error(`session probe returned ${session.status()}`);
        }
        const sessionBody = (await session.json());
        const csrf = decodeURIComponent(csrfCookie.value);
        const withoutCsrf = await page.request.patch(`${origin}/api/settings`, {
            data: { theme: 'dark' },
        });
        if (withoutCsrf.status() !== 403) {
            throw new Error('Admin mutation without CSRF must return 403');
        }
        const withCsrf = await page.request.patch(`${origin}/api/settings`, {
            headers: { 'X-CSRF-Token': csrf },
            data: { theme: 'dark' },
        });
        if (sessionBody.user?.role === 'viewer') {
            if (withCsrf.status() !== 403) {
                throw new Error('viewer Admin writes must return 403');
            }
        }
        else if (withCsrf.status() !== 200) {
            throw new Error(`Admin settings update returned ${withCsrf.status()}`);
        }
        const logout = await page.request.post(`${origin}/api/auth/logout`, {
            headers: { 'X-CSRF-Token': csrf },
        });
        if (logout.status() !== 204) {
            throw new Error(`Admin logout returned ${logout.status()}`);
        }
        const afterLogout = await page.request.get(`${origin}/api/auth/session`);
        if (afterLogout.status() !== 401) {
            throw new Error('the Admin session survived logout');
        }
        return;
    }
    /*
     * ## The workbench is the whole AI unit, so the check is about the page
     *
     * This used to probe `${url}/ai-host/health` and then drive a read-only
     * replay through `/ai-host/snapshots` and `/ai-host/commands`. The unit no
     * longer runs a Host: with BYOK the reader's provider is the upstream, and
     * `/ai-host/` answers 404 by design.
     *
     * What a deployed workbench has to show is therefore:
     *
     *   * it serves its shell, and the shell executes;
     *   * the Host mode is not offered — a build that still listed it would
     *     let a reader pick an endpoint that is gone;
     *   * BYOK is reachable and the provider panel opens, because that is the
     *     only upstream this build has.
     *
     * The write path is not exercised: it goes to a provider the acceptance
     * has no key for. `check:byok` in the app drives a real gateway against a
     * fixture; this check is about the deployment.
     */
    /*
     * ## Which workbench this is, decided before asserting on it
     *
     * Two shapes exist and they are deliberately different products:
     *
     *   Host-backed (full-stack integration)  offers the Agent mode and reads
     *                                         `/ai-host/`; its composer is
     *                                         `zw-ai-composer`
     *   BYOK-only (the production unit)       offers no Agent mode at all and
     *                                         renders `[data-testid="byok-input"]`
     *
     * The checks below used to assume the second and were run against both, so
     * the integration waited forty-five seconds for a test id that build does
     * not render, and the production unit would have failed the mirror image.
     *
     * The menu is read first because it is what distinguishes them: it exists
     * in both, and `mode-host` is the fact that differs.
     */
    const hostModeOffered = await page.evaluate(`(() => {
      const menu = document.querySelector('[data-testid="model-menu"]')
      if (!menu) return null
      return menu.querySelector('[data-testid="mode-host"]') !== null
    })()`)
    if (hostModeOffered === null) {
        throw new Error('the workbench did not render its model menu')
    }

    if (hostModeOffered) {
        /*
         * The integration shape runs a real Host: the composer it renders is
         * the Host one, and the deployment it belongs to declares the service
         * that answers it. Asserting that here is what keeps the integration
         * from silently becoming a BYOK deployment of a Host-backed product.
         */
        await page
            .locator('zw-ai-composer textarea')
            .waitFor({ state: 'visible', timeout: 45_000 })
        return
    }

    /*
     * The production shape. No Host is deployed, so a build that offered the
     * mode would send a reader to an endpoint nginx answers 404 for.
     */
    await page
        .locator('[data-testid="byok-input"]')
        .waitFor({ state: 'visible', timeout: 45_000 })

    /*
     * ## BYOK is already the mode; the menu item may not be visible
     *
     * With the Host gone the picker stopped offering a choice: BYOK is
     * pre-selected and its menu item renders `aria-checked="true"` — in the
     * DOM, hidden on screen, because a menu with one option nobody can switch
     * away from is not a menu.
     */
    const byokMode = page.locator('[data-testid="mode-byok"]')
    const byokChecked = await byokMode.getAttribute('aria-checked')
    if (byokChecked !== 'true') {
        if (!(await byokMode.isVisible())) {
            throw new Error('the workbench offers BYOK as neither the selected mode nor a visible choice')
        }
        await byokMode.click()
    }

    const providerPanel = page.locator('[data-testid="byok-composer"]')
    await providerPanel.waitFor({ state: 'visible', timeout: 20_000 })
    if ((await providerPanel.count()) === 0) {
        throw new Error('the BYOK provider panel did not open')
    }
}

async function assertSandboxIsolation(page, product, mode) {
    if (product !== 'webc-studio' && product !== 'native-lab')
        return;
    const frameElement = page.locator('[data-testid="preview-frame"]');
    const src = await frameElement.getAttribute('src');
    if (!src)
        throw new Error('preview sandbox frame has no origin');
    const sandboxOrigin = new URL(src, page.url()).origin;
    if (sandboxOrigin === new URL(page.url()).origin) {
        throw new Error('playground sandbox shares the host origin');
    }
    /*
     * Wait for the frame to attach, rather than sampling once.
     *
     * An iframe element with the right `src` exists before its document has a
     * frame object, and an opaque-origin sandbox reports `about:blank` until
     * the initial navigation commits. Reading `page.frames()` at that moment
     * throws `playground sandbox frame is missing` for a product that is
     * working — the failure appeared on one product and not the other in the
     * same run, which is the signature of a race rather than a defect.
     *
     * The wait is bounded and the error keeps the observed URLs, so a real
     * absence is still reported as an absence.
     */
    /*
     * The frame is re-read on every attempt, not re-used.
     *
     * Finding the frame and then evaluating in it are two steps, and the
     * product replaces its preview iframe when a compile finishes — which is
     * exactly what the smoke check just triggered. The element found a moment
     * earlier is detached by then, and Playwright reports that as
     * `frame.evaluate: Frame was detached`, which reads like a broken product
     * rather than a frame that was replaced between two lines.
     *
     * So the whole find-and-read is retried. A frame that is genuinely missing
     * still fails, with the URLs it did see.
     */
    const deadline = Date.now() + 20_000;
    let opaque;
    let lastError;
    while (Date.now() < deadline) {
        const frame = page
            .frames()
            .find(candidate => candidate !== page.mainFrame() &&
            candidate.url().startsWith(sandboxOrigin));
        if (frame) {
            try {
                opaque = await frame.evaluate(() => globalThis.origin);
                break;
            }
            catch (error) {
                /* Detached between the lookup and the read: try the new frame. */
                lastError = error;
            }
        }
        await page.waitForTimeout(200);
    }
    if (opaque === undefined) {
        const seen = page
            .frames()
            .map(candidate => candidate.url())
            .join(', ');
        throw new Error(lastError
            ? `the sandbox frame was replaced while it was being read (${String(lastError.message).slice(0, 120)}); frames seen: ${seen}`
            : `playground sandbox frame is missing; frames seen: ${seen}`);
    }
    if (opaque !== 'null') {
        throw new Error(`playground sandbox origin is ${String(opaque)}, expected opaque`);
    }
    if (mode === 'online' && new URL(sandboxOrigin).protocol !== 'https:') {
        throw new Error('playground sandbox must be served over HTTPS online');
    }
}
function validateBrowserUrl(url, mode, manifest) {
    if (url.protocol === 'data:' || url.protocol === 'blob:')
        return;
    if (mode === 'online') {
        if (url.protocol !== 'https:')
            throw new Error(`blocked ${url.protocol}`);
        if (!(manifest.allowedPorts ?? ['443']).includes(url.port || '443'))
            throw new Error('blocked unapproved port');
        if (!manifest.allowedHosts.includes(url.hostname.toLowerCase())) {
            throw new Error(`blocked host ${url.hostname}`);
        }
        return;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new Error(`blocked ${url.protocol}`);
    }
    if (!isLoopbackHost(url.hostname))
        throw new Error('blocked non-loopback host');
}
async function launchEngine(engine, name, hostRules) {
    const args = hostRules ? [`--host-resolver-rules=${hostRules}`] : [];
    if (name === 'chromium') {
        try {
            return await engine.launch({ headless: true, channel: 'chromium', args });
        }
        catch {
            return engine.launch({ headless: true, args });
        }
    }
    return engine.launch({ headless: true });
}
async function buildHostResolverRules(hosts) {
    const rules = [];
    for (const host of hosts) {
        const addresses = await dnsLookup(host, { all: true, verbatim: true });
        if (addresses.length === 0)
            throw new Error(`no DNS address for ${host}`);
        for (const entry of addresses) {
            if (isPrivateAddress(entry.address)) {
                throw new Error(`host ${host} resolves to a private address`);
            }
        }
        const preferred = addresses.find(entry => entry.family === 4) ?? addresses[0];
        rules.push(`MAP ${host} ${preferred.address}`);
    }
    return rules.join(', ');
}
async function fetchChecked(value, mode, manifest) {
    let current = new URL(value);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        assertUrlPolicy(current, mode, manifest);
        const addresses = await resolveAllowed(current, mode);
        const response = await requestHop(current, addresses);
        if (isRedirect(response.status)) {
            const location = response.headers.location;
            if (typeof location !== 'string') {
                throw new Error(`redirect ${response.status} without Location`);
            }
            current = new URL(location, current);
            continue;
        }
        return {
            ...response,
            finalUrl: current.href,
        };
    }
    throw new Error(`too many redirects (> ${MAX_REDIRECTS})`);
}
function assertUrlPolicy(url, mode, manifest) {
    if (url.username || url.password)
        throw new Error('URL credentials are not allowed');
    if (mode === 'online') {
        if (url.protocol !== 'https:')
            throw new Error('online checks require HTTPS');
        if (!(manifest.allowedPorts ?? ['443']).includes(url.port || '443'))
            throw new Error('online checks require an approved HTTPS port');
        const host = url.hostname.toLowerCase();
        if (net.isIP(host.replace(/^\[|\]$/g, '')) !== 0) {
            throw new Error('online checks require a DNS hostname');
        }
        if (!manifest.allowedHosts.includes(host)) {
            throw new Error(`host ${host} is not in allowedHosts`);
        }
        return;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new Error('local checks require HTTP(S)');
    }
    if (!isLoopbackHost(url.hostname)) {
        throw new Error('local checks require a loopback host');
    }
}
async function resolveAllowed(url, mode) {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const literal = net.isIP(host);
    const addresses = literal
        ? [{ address: host, family: literal }]
        : await dnsLookup(host, { all: true, verbatim: true });
    if (addresses.length === 0)
        throw new Error(`no DNS address for ${host}`);
    for (const entry of addresses) {
        if (isPrivateAddress(entry.address) &&
            !(mode === 'local' && isLoopbackAddress(entry.address))) {
            throw new Error(`host ${host} resolves to a private address`);
        }
    }
    if (mode === 'online' &&
        addresses.some(entry => entry.family !== 4 && entry.family !== 6)) {
        throw new Error(`host ${host} resolved to an unsupported family`);
    }
    return addresses;
}
function requestHop(url, addresses) {
    const transport = url.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
        const request = transport.request({
            protocol: url.protocol,
            hostname: url.hostname,
            port: url.port || undefined,
            path: `${url.pathname}${url.search}`,
            method: 'GET',
            headers: {
                host: url.host,
                'user-agent': 'zeus-deployment-acceptance/2',
                accept: 'text/html,application/json;q=0.9,*/*;q=0.8',
            },
            ...(url.protocol === 'https:' ? { servername: url.hostname } : {}),
            /*
             * ## The lookup callback answers with an array, not three arguments
             *
             * Node's `dns.lookup` has two shapes: `cb(err, address, family)`
             * when called without `all`, and `cb(err, addresses)` when `all` is
             * true. A custom `lookup` passed to `http.request` is expected to
             * follow whichever shape the caller asked for, and Node decides
             * that from the options object it passes in — not from how many
             * arguments this function calls back with.
             *
             * This called back with three arguments while Node had asked for
             * the `all` form, so the `address` argument was read as an array of
             * entries, `undefined` was read as the address, and every online
             * acceptance died with `Invalid IP address: undefined` before a
             * single byte was requested. Measured on the production host
             * (Node v22.23.5): the three-argument form throws, and
             * `callback(null, [{ address, family }])` answers 200.
             *
             * `options.all` is read rather than assumed, because a Node that
             * asks for the single form would get an array and fail the mirror
             * image of the same way.
             */
            lookup: (hostname, options, callback) => {
                const address = addresses[0];
                if (!address) {
                    callback(new Error(`no allowed address for ${hostname}`), '', 0);
                    return;
                }
                if (options?.all) {
                    callback(null, [{ address: address.address, family: address.family }]);
                    return;
                }
                callback(null, address.address, address.family);
            },
            timeout: HOP_TIMEOUT_MS,
        }, response => {
            const chunks = [];
            let bytes = 0;
            response.on('data', (chunk) => {
                bytes += chunk.byteLength;
                if (bytes > MAX_BODY_BYTES) {
                    response.destroy(new Error('response body exceeds 2 MiB'));
                    return;
                }
                chunks.push(chunk);
            });
            response.on('error', reject);
            response.on('end', () => {
                const bytes = Buffer.concat(chunks);
                resolve({
                    status: response.statusCode ?? 0,
                    headers: response.headers,
                    contentType: String(response.headers['content-type'] ?? ''),
                    body: bytes.toString('utf8'),
                    bytes,
                });
            });
        });
        request.on('timeout', () => request.destroy(new Error(`request timed out after ${HOP_TIMEOUT_MS} ms`)));
        request.on('error', reject);
        request.end();
    });
}
function isRedirect(status) {
    return (status === 301 ||
        status === 302 ||
        status === 303 ||
        status === 307 ||
        status === 308);
}
function readProvenance(file, manifest, mode) {
    if (!file) {
        return mode === 'online'
            ? { errors: ['online acceptance requires a CI provenance record'] }
            : { errors: [] };
    }
    const value = readJsonFile(file);
    if (value === undefined) {
        return mode === 'online'
            ? { errors: [`provenance missing: ${file}`] }
            : { errors: [] };
    }
    return verifyProvenance(value, manifest);
}
function readJsonFile(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    }
    catch {
        return undefined;
    }
}
function parseJson(value, label) {
    try {
        return JSON.parse(value);
    }
    catch {
        throw new Error(`${label} is not valid JSON`);
    }
}
function expectedCommitFor(product, coreCommit, uiCommit) {
    return product === 'ai-workbench' ? uiCommit : coreCommit;
}
function isCommit(value) {
    return typeof value === 'string' && /^[0-9a-f]{40}$/i.test(value);
}
function isDigest(value) {
    return typeof value === 'string' && /^sha256:[0-9a-f]{64}$/i.test(value);
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function git(root, args) {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}
function main() {
    const { values } = parseArgs({
        options: {
            manifest: { type: 'string', default: 'temp/release/deployment.json' },
            mode: { type: 'string', default: 'online' },
            browsers: { type: 'string', default: 'chromium' },
            'core-commit': { type: 'string' },
            'ui-commit': { type: 'string' },
            provenance: { type: 'string' },
            'write-mode': { type: 'string', default: 'none' },
            tenant: { type: 'string' },
            output: {
                type: 'string',
                default: 'temp/release/deployment-acceptance.json',
            },
        },
    });
    const mode = values.mode === 'local' ? 'local' : 'online';
    const coreCommit = values['core-commit'] ?? git(process.cwd(), ['rev-parse', 'HEAD']);
    const uiCommit = values['ui-commit'] ?? process.env.ZEUS_UI_COMMIT ?? '';
    const engines = (values.browsers ?? 'chromium')
        .split(',')
        .map(value => value.trim())
        .filter(Boolean);
    const writeMode = values['write-mode'] === 'isolated' ? 'isolated' : 'none';
    void runDeploymentAcceptance({
        manifestFile: path.resolve(values.manifest ?? ''),
        mode,
        coreCommit,
        uiCommit,
        engines,
        ...(values.provenance
            ? { provenanceFile: path.resolve(values.provenance) }
            : {}),
        writeMode,
        tenant: values.tenant ?? process.env.ZEUS_ACCEPTANCE_TENANT,
    }).then(report => {
        const output = path.resolve(values.output ?? '');
        fs.mkdirSync(path.dirname(output), { recursive: true });
        fs.writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
        console.log(`${report.decision}: ${path.relative(process.cwd(), output)}`);
        for (const result of report.products) {
            console.log(`- ${result.product}: ${result.status} ${result.url}`);
            for (const line of result.evidence)
                console.log(`  ${line}`);
            if (result.error)
                console.log(`  error: ${result.error}`);
        }
        for (const blocker of report.blockers)
            console.log(`- ${blocker}`);
        if (report.decision !== 'ONLINE_ACCEPTED' &&
            report.decision !== 'LOCAL_VALIDATED') {
            process.exitCode = 1;
        }
    });
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    main();
}
